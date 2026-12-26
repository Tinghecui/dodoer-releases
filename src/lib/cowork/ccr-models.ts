// 更新 ccr 以后多了哪些模型（设置收拢第 2 步）。
//
// 模型列表不是工作台自己的表，是 ccr 里那版 Claude Code 起会话时报上来的；
// 中继的 /version 里也没有模型信息。所以更新之前说不出「更新后能用哪些新
// 模型」，只能事后比：点更新时记下模型菜单里现在有哪些（工作台按智能体缓存
// 着上次的列表，lib/selectors-cache.ts），装完以后新开的会话报上来的列表里
// 多出来的，就是新增的。
//
// 设置开在另一个窗口，所以记在 localStorage 里，两边都读得到。

import { useSyncExternalStore } from "react"

import { hostScopedKey } from "@/lib/cowork/host-key"
import { MODEL_CONFIG_OPTION_ID } from "@/lib/model-config-groups"
import { allSelectChoices, selectorsCache } from "@/lib/selectors-cache"

/** 本机的键；连着远程主机时后面带主机（`storageKey`） */
export const CCR_MODELS_KEY = "cowork:ccr-models:v1"
// 每台主机各记各的：这台更新的 ccr，不拿另一台的会话报的模型来比
const storageKey = () => hostScopedKey(CCR_MODELS_KEY)
// 更新完一直没开新会话的：过了这么久就不比了
const MAX_AGE_MS = 7 * 24 * 3600_000
const MAX_NAMES = 8
const MAX_NAME_CHARS = 60

interface Saved {
  /** 更新前的 ccr 版本 */
  from: string | null
  /** 更新前模型菜单里的那些（只记值） */
  before: string[]
  /** 装完以后的版本；还没装完是 undefined */
  to?: string | null
  /** 比出来多的那些的名字；还没比出来是 undefined */
  added?: string[]
  at: number
}

export interface CcrModelsAdded {
  to: string | null
  added: string[]
}

const listeners = new Set<() => void>()
let cachedRaw: string | null | undefined
let cachedKey: string | undefined
let cachedView: CcrModelsAdded | null = null

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function emit(): void {
  for (const listener of listeners) listener()
}

function read(): Saved | null {
  const s = store()
  if (!s) return null
  try {
    const raw = s.getItem(storageKey())
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    const r = parsed as Record<string, unknown>
    if (typeof r.at !== "number" || Date.now() - r.at > MAX_AGE_MS) return null
    if (
      !Array.isArray(r.before) ||
      !r.before.every((v) => typeof v === "string")
    ) {
      return null
    }
    const added =
      Array.isArray(r.added) && r.added.every((v) => typeof v === "string")
        ? (r.added as string[])
        : undefined
    return {
      from: typeof r.from === "string" ? r.from : null,
      before: r.before as string[],
      ...("to" in r ? { to: typeof r.to === "string" ? r.to : null } : {}),
      ...(added ? { added } : {}),
      at: r.at,
    }
  } catch {
    return null
  }
}

function write(saved: Saved | null): void {
  const s = store()
  if (!s) return
  try {
    if (saved) s.setItem(storageKey(), JSON.stringify(saved))
    else s.removeItem(storageKey())
  } catch {
    // 存不进去：只是说不出新增了哪些模型
  }
  emit()
}

/** 点更新时：记下 Claude 的模型菜单里现在有哪些。没有缓存的列表就没法比，不记。 */
export function snapshotCcrModels(from: string | null): void {
  const options = selectorsCache.get("claude_code")?.configOptions ?? []
  const model = options.find(
    (option) =>
      option.id === MODEL_CONFIG_OPTION_ID && option.kind.type === "select"
  )
  const before =
    model && model.kind.type === "select"
      ? allSelectChoices(model.kind).map((choice) => choice.value)
      : []
  write(before.length > 0 ? { from, before, at: Date.now() } : null)
}

/** 装完时：版本变了才往下比；没变、没装上就不比了。 */
export function markCcrModelsUpdated(to: string | null): void {
  const saved = read()
  if (!saved) {
    write(null)
    return
  }
  if (!to || to === saved.from) write(null)
  else if (saved.to === undefined) write({ ...saved, to })
}

/**
 * 一个 Claude 会话报上来的模型列表（模型菜单拿到的那一份）。更新完以后，里面
 * 有更新前没有的，就记成新增的。还在用旧版的会话报的是老列表，比不出东西，
 * 不当成「没有新增」。
 */
export function noteCcrModels(
  models: readonly { value: string; name: string }[]
): void {
  const saved = read()
  if (!saved || saved.to === undefined || saved.added) return
  const before = new Set(saved.before)
  const added = models
    .filter((model) => !before.has(model.value))
    .slice(0, MAX_NAMES)
    .map((model) => {
      const name = (model.name || model.value).trim()
      return name.length > MAX_NAME_CHARS
        ? `${name.slice(0, MAX_NAME_CHARS)}…`
        : name
    })
    .filter(Boolean)
  if (added.length > 0) write({ ...saved, added })
}

/** 比出来的结果；还没比出来、没有可比的是 null */
export function ccrModelsAdded(): CcrModelsAdded | null {
  const saved = read()
  if (!saved || !saved.added || saved.added.length === 0) return null
  return { to: saved.to ?? null, added: saved.added }
}

/** 「知道了」：不再显示 */
export function dismissCcrModelsAdded(): void {
  write(null)
}

function snapshot(): CcrModelsAdded | null {
  const key = storageKey()
  let raw: string | null = null
  try {
    raw = store()?.getItem(key) ?? null
  } catch {
    raw = null
  }
  if (raw !== cachedRaw || key !== cachedKey) {
    cachedRaw = raw
    cachedKey = key
    cachedView = ccrModelsAdded()
  }
  return cachedView
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  // 另一个窗口（设置、工作区）写的
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey()) listener()
  }
  window.addEventListener("storage", onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("storage", onStorage)
  }
}

export function useCcrModelsAdded(): CcrModelsAdded | null {
  return useSyncExternalStore(subscribe, snapshot, () => null)
}
