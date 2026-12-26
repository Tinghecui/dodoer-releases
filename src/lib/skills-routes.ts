// 「技能」和「技能包」合成一页以后的地址。旧地址都落到新页面上对应的位置，
// 其他参数（特别是 remoteConnectionId）原样带上。

export type SkillsTab = "builtin" | "mine"
export type SkillGroupKey = "coding" | "science" | "office" | "ui"

export const SKILL_GROUP_KEYS: readonly SkillGroupKey[] = [
  "coding",
  "science",
  "office",
  "ui",
]

export const SKILLS_PAGE_PATH = "/settings/skills"

export function normalizeSkillsTab(raw: string | null | undefined): SkillsTab {
  return raw === "mine" ? "mine" : "builtin"
}

export function normalizeSkillGroup(
  raw: string | null | undefined
): SkillGroupKey | null {
  return SKILL_GROUP_KEYS.includes(raw as SkillGroupKey)
    ? (raw as SkillGroupKey)
    : null
}

/** 技能名只放行这些字符，别的不进地址 */
export function normalizeSkillParam(
  raw: string | null | undefined
): string | null {
  const value = raw?.trim() ?? ""
  return /^[A-Za-z0-9._-]{1,128}$/.test(value) ? value : null
}

// 旧「技能包」页的标签 → 新页面的位置
const LEGACY_PACK_TABS: Record<
  string,
  { tab: SkillsTab; group?: SkillGroupKey }
> = {
  experts: { tab: "builtin", group: "coding" },
  science: { tab: "builtin", group: "science" },
  office: { tab: "builtin", group: "office" },
  ui: { tab: "builtin", group: "ui" },
  custom: { tab: "mine" },
}

// 更早的三个独立页面
const LEGACY_PAGES: Record<string, SkillGroupKey> = {
  "/settings/experts": "coding",
  "/settings/science": "science",
  "/settings/office-tools": "office",
}

/**
 * 旧地址该跳到哪。`pathname` 是旧页面的路径，`search` 是它带的查询串
 * （有没有开头的 `?` 都行）。
 */
export function legacySkillsRedirect(pathname: string, search: string): string {
  const params = new URLSearchParams(search)
  // 静态导出的页面文件名带 .html，有人存的是那种地址
  const path = pathname.replace(/\/+$/, "").replace(/\.html$/, "")
  const page = LEGACY_PAGES[path]
  const target = page
    ? { tab: "builtin" as SkillsTab, group: page }
    : (LEGACY_PACK_TABS[params.get("tab") ?? ""] ?? {
        tab: "builtin" as SkillsTab,
      })
  params.set("tab", target.tab)
  if (target.group) params.set("group", target.group)
  else params.delete("group")
  return `${SKILLS_PAGE_PATH}?${params.toString()}`
}
