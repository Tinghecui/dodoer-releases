// 更新 ccr 以后多了哪些模型：没有接口能事先说，只能事后比。更新前记下模型
// 菜单里有哪些；更新完、新开的会话报上来的列表里多出来的，就是新增的。
import { beforeEach, describe, expect, it, vi } from "vitest"

const host = vi.hoisted(() => ({ remote: null as number | null }))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => host.remote,
}))

import {
  resetSelectorsCacheForTests,
  selectorsCache,
} from "@/lib/selectors-cache"
import type { SessionConfigOptionInfo } from "@/lib/types"
import {
  CCR_MODELS_KEY,
  ccrModelsAdded,
  dismissCcrModelsAdded,
  markCcrModelsUpdated,
  noteCcrModels,
  snapshotCcrModels,
} from "./ccr-models"

const model = (...values: string[]): SessionConfigOptionInfo => ({
  id: "model",
  name: "Model",
  kind: {
    type: "select",
    current_value: values[0],
    options: values.map((value) => ({ value, name: value.toUpperCase() })),
    groups: [],
  },
})
const choices = (...values: string[]) =>
  values.map((value) => ({ value, name: value.toUpperCase() }))

function cacheModels(...values: string[]) {
  selectorsCache.set("claude_code", {
    modes: null,
    configOptions: [model(...values)],
  })
}

beforeEach(() => {
  host.remote = null
  localStorage.clear()
  resetSelectorsCacheForTests()
})

describe("ccr 更新前后对比模型列表", () => {
  it("更新后新开的会话多报了两个模型：列出这两个的名字", () => {
    cacheModels("opus-5", "sonnet-5")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    expect(ccrModelsAdded()).toBeNull()

    noteCcrModels(choices("opus-5", "opus-5-6", "sonnet-5", "sonnet-5-6"))
    expect(ccrModelsAdded()).toEqual({
      to: "2.1.354",
      added: ["OPUS-5-6", "SONNET-5-6"],
    })
  })

  it("还在用旧版的会话报的是老列表：不当成「没有新增」，等新会话", () => {
    cacheModels("opus-5", "sonnet-5")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    noteCcrModels(choices("opus-5", "sonnet-5"))
    expect(ccrModelsAdded()).toBeNull()
    noteCcrModels(choices("opus-5", "sonnet-5", "haiku-5"))
    expect(ccrModelsAdded()?.added).toEqual(["HAIKU-5"])
    // 之后旧会话再报老列表，结果不丢
    noteCcrModels(choices("opus-5", "sonnet-5"))
    expect(ccrModelsAdded()?.added).toEqual(["HAIKU-5"])
  })

  it("还没装完（没标记更新完）时不比", () => {
    cacheModels("opus-5")
    snapshotCcrModels("2.1.339")
    noteCcrModels(choices("opus-5", "opus-5-6"))
    expect(ccrModelsAdded()).toBeNull()
  })

  it("版本没变、没装上：不比，记下的那份删掉", () => {
    cacheModels("opus-5")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.339")
    expect(localStorage.getItem(CCR_MODELS_KEY)).toBeNull()
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated(null)
    expect(localStorage.getItem(CCR_MODELS_KEY)).toBeNull()
  })

  it("更新前没有缓存的模型列表（没开过 Claude 会话）：没法比，不记", () => {
    snapshotCcrModels("2.1.339")
    expect(localStorage.getItem(CCR_MODELS_KEY)).toBeNull()
    markCcrModelsUpdated("2.1.354")
    noteCcrModels(choices("opus-5"))
    expect(ccrModelsAdded()).toBeNull()
  })

  it("点「知道了」以后不再显示；存得太久的不算", () => {
    cacheModels("opus-5")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    noteCcrModels(choices("opus-5", "opus-5-6"))
    expect(ccrModelsAdded()).not.toBeNull()
    dismissCcrModelsAdded()
    expect(ccrModelsAdded()).toBeNull()
    expect(localStorage.getItem(CCR_MODELS_KEY)).toBeNull()

    const now = vi.spyOn(Date, "now")
    now.mockReturnValue(1_000_000)
    cacheModels("opus-5")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    now.mockReturnValue(1_000_000 + 8 * 24 * 3600_000)
    noteCcrModels(choices("opus-5", "opus-5-6"))
    expect(ccrModelsAdded()).toBeNull()
    now.mockRestore()
  })

  it("名字太长、太多的截掉；存的东西坏了当没有", () => {
    cacheModels("a")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    noteCcrModels([
      { value: "a", name: "A" },
      { value: "long", name: "x".repeat(200) },
      ...Array.from({ length: 20 }, (_, i) => ({
        value: `m${i}`,
        name: `M${i}`,
      })),
    ])
    const added = ccrModelsAdded()?.added ?? []
    expect(added.length).toBeLessThanOrEqual(8)
    expect(added[0].length).toBeLessThanOrEqual(61)
    localStorage.setItem(CCR_MODELS_KEY, "{不是 JSON")
    expect(ccrModelsAdded()).toBeNull()
    localStorage.setItem(CCR_MODELS_KEY, JSON.stringify({ added: "x" }))
    expect(ccrModelsAdded()).toBeNull()
  })
})

describe("按主机分开", () => {
  it("连着远程主机时键带主机：这台更新的 ccr，不拿另一台会话报的模型来比", () => {
    host.remote = 7
    cacheModels("opus", "sonnet")
    snapshotCcrModels("2.1.339")
    markCcrModelsUpdated("2.1.354")
    expect(localStorage.getItem(`${CCR_MODELS_KEY}:remote-7`)).not.toBeNull()
    expect(localStorage.getItem(CCR_MODELS_KEY)).toBeNull()

    // 另一台主机的会话报上来的列表：和这台的更新没关系
    host.remote = 8
    noteCcrModels(choices("opus", "sonnet", "fable"))
    expect(ccrModelsAdded()).toBeNull()
    host.remote = null
    noteCcrModels(choices("opus", "sonnet", "fable"))
    expect(ccrModelsAdded()).toBeNull()

    host.remote = 7
    expect(ccrModelsAdded()).toBeNull()
    noteCcrModels(choices("opus", "sonnet", "fable"))
    expect(ccrModelsAdded()).toEqual({ to: "2.1.354", added: ["FABLE"] })
    // 在别的主机上点「知道了」收不掉这台的
    host.remote = 8
    dismissCcrModelsAdded()
    host.remote = 7
    expect(ccrModelsAdded()).not.toBeNull()
  })
})
