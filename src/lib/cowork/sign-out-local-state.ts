// #2660：退出登录时清掉本机存的、能看出工作内容的记录：打开的标签、已读记录、
// 项目路径。没发出的草稿（输入框、自动化、快速笔记、画布草稿）和主题、布局这类
// 界面偏好保留：同一个人重新登录还能接着写（产品原则：草稿不能悄悄丢）。
//
// 键名照抄各自的模块（这里不 import 它们：账户菜单不该为了退出把标签栏、
// 侧栏的整套状态都拉进来）。那边改了键名，这里要跟着改。

/** 整个删掉的键（前缀匹配）。 */
const REMOVED_PREFIXES = [
  // 已读记录（stores/conversation-seen-store.ts）
  "jenny:conversation-seen:v1",
  // 打开的文件标签，带项目里的文件路径（lib/files/file-tab-persistence.ts）
  "workspace:file-tabs:",
  // 内置浏览器打开的标签和网址（lib/browser/browser-tab-persistence.ts）
  "browser:tabs:",
  // 键里带项目路径（components/layout/aux-panel-git-log-tab.tsx）
  "codeg:gitlog:selection:",
  "codeg:gitlog:recent-authors:",
  // 键里带项目路径（lib/advertised-commands-store.ts）
  "codeg:advertised-commands:",
  // 每个项目上次用的命令（components/layout/command-dropdown.tsx）
  "lastCmd:",
]

/** 整个删掉的键（完全匹配）。 */
const REMOVED_KEYS = [
  // 上次停在哪个项目（lib/last-active-context-storage.ts）
  "codeg:last-active-context:v1",
  // 思维导图打开的项目（stores/mindmap-view-store.ts）
  "jenny:mindmap-project:v1",
]

/** 存在 sessionStorage 里、要删的键。 */
const REMOVED_SESSION_KEYS = [
  // 打开的终端和它们的工作目录（contexts/terminal-context.tsx）
  "codeg:terminal-session:v1",
]

/** 标签组记录（stores/tab-store.ts，远端窗口后面带 `:remote-<id>`）。 */
const TAB_GROUPS_KEY = "workspace:tab-groups:v1"

/**
 * 标签组记录不能整个删：没发出的草稿标签记在里面，登录后读不到它们，草稿文字
 * 会被当成孤儿扫掉。只留草稿标签和分栏布局，会话标签、选中项、各项目的视图都
 * 去掉。读不懂的整个删。
 */
function scrubTabGroups(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== "object") return null
    const drafts = Array.isArray(parsed.drafts) ? parsed.drafts : []
    if (drafts.length === 0) return null
    const draftIds = new Set(
      drafts
        .map((d) =>
          d && typeof d === "object" ? (d as { id?: unknown }).id : null
        )
        .filter((id): id is string => typeof id === "string")
    )
    const out: Record<string, unknown> = {
      layout: parsed.layout,
      assignments: {},
      selection: {},
      tileByGroup:
        parsed.tileByGroup && typeof parsed.tileByGroup === "object"
          ? parsed.tileByGroup
          : {},
      drafts,
      activeDraft:
        typeof parsed.activeDraft === "string" &&
        draftIds.has(parsed.activeDraft)
          ? parsed.activeDraft
          : null,
      activeConversation: null,
    }
    if (
      typeof parsed.readFailedFiller === "string" &&
      draftIds.has(parsed.readFailedFiller)
    ) {
      out.readFailedFiller = parsed.readFailedFiller
    }
    return JSON.stringify(out)
  } catch {
    return null
  }
}

/** 退出登录时调（同步）。存储用不了的环境什么也不做。 */
export function clearWorkspaceLocalStateOnSignOut(): void {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key) keys.push(key)
    }
    for (const key of keys) {
      if (
        REMOVED_KEYS.includes(key) ||
        REMOVED_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        localStorage.removeItem(key)
        continue
      }
      if (key === TAB_GROUPS_KEY || key.startsWith(`${TAB_GROUPS_KEY}:`)) {
        const kept = scrubTabGroups(localStorage.getItem(key) ?? "")
        if (kept == null) localStorage.removeItem(key)
        else localStorage.setItem(key, kept)
      }
    }
  } catch {
    // localStorage 用不了（隐私模式之类）就没东西可清。
  }
  try {
    for (const key of REMOVED_SESSION_KEYS) sessionStorage.removeItem(key)
  } catch {
    // 同上。
  }
}
