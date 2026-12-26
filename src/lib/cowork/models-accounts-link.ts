// 从别处（聊天框的模型菜单、「没登录」的按钮）跳到设置 → 智能体时，让顶上的
// 「模型和账户」展开对应那一栏。
//
// 设置开在另一个窗口（网页是新窗口，桌面是另一个 webview），地址由后端拼、只认
// `agent` 和 `focus` 两个参数，前端加不进别的。所以要展开哪一栏放在 localStorage
// 里带过去：同一个站点的窗口共用它，设置窗口已经开着时还能靠 `storage` 事件
// 当场收到。只留一分钟、取一次就删，过后再打开设置不会突然展开。
// 这是只改前端时的凑合办法；以后后端认了新参数，改成放在地址里。

import type { AiKind } from "@/lib/cowork/ai-accounts"
import { hostScopedKey } from "@/lib/cowork/host-key"
import type { AgentType } from "@/lib/types"

/** 本机的键；连着远程主机时后面带主机（`requestKey`） */
export const MODELS_ACCOUNTS_REQUEST_KEY = "cowork:models-accounts:open:v1"
// 每台主机各记各的：这台点的「管理模型和账户」，不让另一台的设置窗口取走
const requestKey = () => hostScopedKey(MODELS_ACCOUNTS_REQUEST_KEY)
const MAX_AGE_MS = 60_000

const KIND_OF_AGENT: Partial<Record<AgentType, AiKind>> = {
  claude_code: "claude",
  codex: "codex",
  grok: "grok",
}
const KINDS: ReadonlySet<string> = new Set<string>(["claude", "codex", "grok"])

/** 这个智能体在「模型和账户」里的那一栏；不归 CoTeam 管的没有 */
export function aiKindOfAgent(
  agentType: AgentType | null | undefined
): AiKind | null {
  return (agentType && KIND_OF_AGENT[agentType]) || null
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** 接下来打开的设置页要展开这个智能体那一栏；没有自己那一栏的清掉上一次的 */
export function requestModelsAccounts(
  agentType: AgentType | null | undefined
): void {
  const store = storage()
  if (!store) return
  const kind = aiKindOfAgent(agentType)
  try {
    if (kind) {
      store.setItem(requestKey(), JSON.stringify({ kind, at: Date.now() }))
    } else {
      store.removeItem(requestKey())
    }
  } catch {
    // 存不进去（隐私模式、满了）：设置页照样打开，只是不展开
  }
}

/** 取走要展开的那一栏：没有、过期了、看不懂的都是 null */
export function takeModelsAccountsRequest(): AiKind | null {
  const store = storage()
  if (!store) return null
  let raw: string | null
  try {
    raw = store.getItem(requestKey())
    if (raw !== null) store.removeItem(requestKey())
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    const { kind, at } = parsed as { kind?: unknown; at?: unknown }
    if (typeof kind !== "string" || !KINDS.has(kind)) return null
    if (typeof at !== "number" || Date.now() - at > MAX_AGE_MS) return null
    return kind as AiKind
  } catch {
    return null
  }
}

/** 设置窗口开着时别的窗口点过来：当场告诉面板。返回退订函数。 */
export function onModelsAccountsRequest(
  listener: (kind: AiKind) => void
): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key !== requestKey()) return
    const kind = takeModelsAccountsRequest()
    if (kind) listener(kind)
  }
  window.addEventListener("storage", onStorage)
  return () => window.removeEventListener("storage", onStorage)
}
