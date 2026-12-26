// 设置 →「智能体」页的地址。模型供应商原来是单独一页，2026-12-25 起是这一页的
// 第二个标签；旧地址跳过来，其他参数（特别是 remoteConnectionId）原样带上。

export type AgentsTab = "agents" | "providers"

export function normalizeAgentsTab(raw: string | null | undefined): AgentsTab {
  return raw === "providers" ? "providers" : "agents"
}

/** 切到 `tab` 以后的查询串（没有参数时是空的）；默认的「智能体」不写进地址 */
export function agentsTabSearch(search: string, tab: AgentsTab): string {
  const params = new URLSearchParams(search)
  if (tab === "agents") params.delete("tab")
  else params.set("tab", tab)
  const rest = params.toString()
  return rest ? `?${rest}` : ""
}
