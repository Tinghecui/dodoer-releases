// 提示文字里的「设置 → 某页」：认出来说的是菜单里的哪一页。
// 两处用：测试拿它核对 10 种语言里写到的页名都是菜单里真有的名字
// （settings-paths.test.ts）；界面拿它把这几个字做成能点的链接
// （components/settings/settings-path-links.tsx）。

import type { SettingsSection } from "@/lib/api"
import {
  hasServerSettings,
  type SettingsScope,
  type SettingsTarget,
} from "@/lib/settings-scope"
import type { TransportEnvironment } from "@/lib/transport/detect"

/** 设置菜单里的页（`SettingsShell.nav` 下的键，和 settings-shell.tsx 的菜单一一对应） */
export type SettingsPageKey =
  | "account"
  | "notifications"
  | "appearance"
  | "agents"
  | "mcp"
  | "skills"
  | "collaboration"
  | "team_admin"
  | "browser"
  | "computer_use"
  | "quick_messages"
  | "shortcuts"
  | "version_control"
  | "chat_channels"
  | "terminal"
  | "system"
  | "data"
  | "web_service"
  | "logs"
  | "changelog"

/**
 * 每一页用 `openSettingsWindow` 的哪个分区直达；null 是后端不认这一页
 * （会落到「外观」），这种只对齐名字、不做链接。
 */
export const SETTINGS_PAGE_SECTION: Record<
  SettingsPageKey,
  SettingsSection | null
> = {
  account: null,
  notifications: "notifications",
  appearance: "appearance",
  agents: "agents",
  mcp: "mcp",
  skills: "skills",
  collaboration: "collaboration",
  team_admin: null,
  browser: "browser",
  computer_use: "computer-use",
  quick_messages: null,
  shortcuts: "shortcuts",
  version_control: "version-control",
  chat_channels: null,
  // 后端认的分区名还是 general：旧地址 /settings/general 会跳到「终端和网络」
  terminal: "general",
  system: "system",
  data: null,
  web_service: "web-service",
  logs: null,
  changelog: "changelog",
}

/**
 * 没有本机服务的桌面窗口（`CODEG_DESKTOP_DAEMON=client`）列哪几页：`app` 的
 * 才列（lib/settings-scope.ts 的 `hasServerSettings`）。菜单怎么分组和这个
 * 无关，见 settings-shell.tsx。
 */
export const SETTINGS_PAGE_SCOPE: Record<SettingsPageKey, SettingsScope> = {
  account: "app",
  notifications: "app",
  appearance: "app",
  shortcuts: "app",
  browser: "app",
  computer_use: "app",
  terminal: "app",
  system: "app",
  data: "app",
  agents: "server",
  mcp: "server",
  skills: "server",
  collaboration: "server",
  team_admin: "server",
  quick_messages: "server",
  chat_channels: "server",
  version_control: "server",
  web_service: "server",
  logs: "server",
  changelog: "server",
}

// 只在电脑上有用的设置页（#1335）：手机布局下菜单不列，直接打开地址时显示
// 「请在电脑上使用」。
export const DESKTOP_ONLY_SETTINGS: ReadonlySet<SettingsPageKey> = new Set([
  "shortcuts",
  "computer_use",
  "web_service",
])

/**
 * 这个环境的设置菜单里有没有这一页。菜单（settings-shell.tsx 的
 * `settingsNavItemsFor`，各个参数的意思见那里）和提示（首页小提示、提示里
 * 的链接）都问这一个函数，免得提示指到一个菜单里没有的页。
 *
 * 「系统」里只有软件更新和这台电脑上的事：手机上、更新由管理员管的网页版里
 * （`updatesManaged`）是空的，不列。
 */
export function isSettingsPageListed(
  page: SettingsPageKey,
  env: TransportEnvironment,
  target: Pick<SettingsTarget, "kind">,
  mobile = false,
  teamAdmin = false,
  account = false,
  updatesManaged = false,
  changelog = false
): boolean {
  return (
    // 连着服务器的窗口也不列：那台服务器本来就开着，从这里关会被拒绝
    !(page === "web_service" && (env === "web" || target.kind === "remote")) &&
    !(page === "system" && (mobile || updatesManaged)) &&
    // 电脑操作只有桌面版（含连服务器的窗口）能用
    !(page === "computer_use" && env === "web") &&
    !(page === "team_admin" && !teamAdmin) &&
    !(page === "account" && !account) &&
    !(page === "changelog" && !changelog) &&
    !(mobile && DESKTOP_ONLY_SETTINGS.has(page)) &&
    // An app running without a local daemon (`CODEG_DESKTOP_DAEMON=
    // client`): only the app's own pages are anyone's settings there.
    (SETTINGS_PAGE_SCOPE[page] === "app" || hasServerSettings(target))
  )
}

/** 这个环境的设置菜单里有的页；各个参数同 `isSettingsPageListed` */
export function listedSettingsPages(
  env: TransportEnvironment,
  target: Pick<SettingsTarget, "kind">,
  mobile = false,
  teamAdmin = false,
  account = false,
  updatesManaged = false,
  changelog = false
): Set<SettingsPageKey> {
  return new Set(
    (Object.keys(SETTINGS_PAGE_SCOPE) as SettingsPageKey[]).filter((page) =>
      isSettingsPageListed(
        page,
        env,
        target,
        mobile,
        teamAdmin,
        account,
        updatesManaged,
        changelog
      )
    )
  )
}

// 只有桌面版的后端认的分区；网页版、手机布局会落到「外观」
const DESKTOP_ONLY_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  "general",
  "web-service",
])

/**
 * 提示里写到的这一页，点了去哪个分区；null 是不做链接：这个环境的菜单里
 * 没有这一页，或者后端不认。
 */
export function settingsSectionFor(
  page: SettingsPageKey | null,
  visible: ReadonlySet<SettingsPageKey>,
  desktop: boolean
): SettingsSection | null {
  if (!page || !visible.has(page)) return null
  const section = SETTINGS_PAGE_SECTION[page]
  if (!section) return null
  return DESKTOP_ONLY_SECTIONS.has(section) && !desktop ? null : section
}

/** 一种语言里各页在菜单上的名字 */
export function settingsPageLabels(messages: {
  SettingsShell: { nav: Record<string, string> }
}): Record<SettingsPageKey, string> {
  const nav = messages.SettingsShell.nav
  const out = {} as Record<SettingsPageKey, string>
  for (const key of Object.keys(SETTINGS_PAGE_SECTION) as SettingsPageKey[]) {
    out[key] = nav[key]
  }
  return out
}

export interface SettingsPathHit {
  /** 「设置」两个字开始的位置 */
  start: number
  /** 页名结束的位置；没认出页名时是箭头后面 */
  end: number
  /** 菜单里的哪一页；写的不是菜单里的名字是 null */
  page: SettingsPageKey | null
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * 找出 `text` 里的「设置 → 某页」。`word` 是这种语言里「设置」的写法，
 * `labels` 是各页在菜单上的名字。页名后面常直接贴着别的字（「里」、韩语的
 * 助词、下一级「→ Pi」），所以不靠标点切，看箭头后面以哪个菜单名开头，取
 * 最长的那个。
 */
export function findSettingsPaths(
  text: string,
  word: string,
  labels: Record<SettingsPageKey, string>
): SettingsPathHit[] {
  const hits: SettingsPathHit[] = []
  if (!word) return hits
  const re = new RegExp(`${escapeRegExp(word)}\\s*(?:→|←|>)\\s*`, "g")
  for (const match of text.matchAll(re)) {
    const start = match.index
    const after = start + match[0].length
    let page: SettingsPageKey | null = null
    let length = 0
    for (const key of Object.keys(labels) as SettingsPageKey[]) {
      const label = labels[key]
      if (label && label.length > length && text.startsWith(label, after)) {
        page = key
        length = label.length
      }
    }
    hits.push({ start, end: after + length, page })
  }
  return hits
}
