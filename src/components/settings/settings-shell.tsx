"use client"

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import {
  Bell,
  Bot,
  BookOpenText,
  ChevronLeft,
  Bubbles,
  Compass,
  DatabaseBackup,
  FileSpreadsheet,
  GitBranch,
  Globe,
  Keyboard,
  Loader2,
  Menu,
  Newspaper,
  MonitorCloud,
  MessageSquareText,
  MonitorCog,
  SendHorizontal,
  Palette,
  PlugZap,
  Settings,
  SquareTerminal,
  UserCog,
  UserRound,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { usePathname } from "next/navigation"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { AppToaster } from "@/components/ui/app-toaster"
import { cn } from "@/lib/utils"
import {
  isMobileLayout,
  leaveSettingsToWorkspace,
  wasOpenedInPage,
} from "@/lib/in-page-navigation"
import { agentsTabSearch, normalizeAgentsTab } from "@/lib/agents-routes"
import { leaveWithGuard } from "@/lib/leave-guard"
import {
  detectEnvironment,
  isIosShell,
  type TransportEnvironment,
} from "@/lib/transport/detect"
import { AppTitleBar } from "@/components/layout/app-title-bar"
import { MobileBackButton } from "@/components/layout/mobile-back-button"
import { DesktopOnlyNotice } from "@/components/layout/desktop-only-notice"
import { useIsMobile } from "@/hooks/use-mobile"
import { useHideDesktopOnly } from "@/hooks/use-hide-desktop-only"
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer"
import { SettingsPageUnavailable } from "@/components/cowork/settings-page-unavailable"
import {
  ChangelogDot,
  useSettingsButtonHint,
} from "@/components/cowork/changelog-hint"
import { useTeamAdminAccess } from "@/lib/cowork/admin"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkIdentity } from "@/lib/cowork/identity"
import { useCoworkInfo, useCoworkInfoLoaded } from "@/lib/cowork/info"
import { brandTitle } from "@/lib/cowork/brand"
import { useDocumentTitle } from "@/lib/cowork/document-title"
import { settingsTargetFor, type SettingsTarget } from "@/lib/settings-scope"
import {
  isSettingsPageListed,
  type SettingsPageKey,
} from "@/lib/settings-paths"
import { updatesMayBeManaged } from "@/components/cowork/managed-updates"
import { ScopeMarkInMenu } from "@/components/settings/scope-mark"
import { SettingsNavContext } from "@/components/settings/settings-nav-context"
import { SettingsRedirect } from "@/components/settings/settings-redirect"
import {
  useServerLabel,
  useSettingsTarget,
} from "@/components/settings/settings-scope"
import {
  useChangelogUnseen,
  useHasChangelog,
} from "@/stores/cowork-changelog-store"

/** 菜单的组，按「想做什么」分，从上到下就是这个次序；没有页的组不画。 */
const SETTINGS_NAV_GROUPS = [
  // 我是谁，有事怎么找我
  "mine",
  // 看着、按着顺手
  "interface",
  // 让它按我的方式干活
  "ai",
  // 我和智能体都要用的东西
  "environment",
  // 管别人
  "team",
  // 更新、备份、出毛病了
  "maintenance",
] as const

type SettingsNavGroup = (typeof SETTINGS_NAV_GROUPS)[number]

interface SettingsNavItem {
  href: string
  labelKey: SettingsPageKey
  icon: ComponentType<{ className?: string }>
  group: SettingsNavGroup
}

const SETTINGS_NAV_ITEMS: SettingsNavItem[] = [
  // CoTeam 的账户和 iOS 壳里的服务器管理（#1986）：只在门户模式或 iOS 壳里
  // 有，见 `settingsNavItemsFor` 的 `account`。
  {
    href: "/settings/account",
    labelKey: "account",
    icon: UserRound,
    group: "mine",
  },
  {
    href: "/settings/notifications",
    labelKey: "notifications",
    icon: Bell,
    group: "mine",
  },
  {
    href: "/settings/chat-channels",
    labelKey: "chat_channels",
    icon: SendHorizontal,
    group: "mine",
  },
  {
    href: "/settings/appearance",
    labelKey: "appearance",
    icon: Palette,
    group: "interface",
  },
  {
    href: "/settings/shortcuts",
    labelKey: "shortcuts",
    icon: Keyboard,
    group: "interface",
  },
  {
    href: "/settings/agents",
    labelKey: "agents",
    icon: Bot,
    group: "ai",
  },
  {
    href: "/settings/skills",
    labelKey: "skills",
    icon: BookOpenText,
    group: "ai",
  },
  {
    href: "/settings/mcp",
    labelKey: "mcp",
    icon: PlugZap,
    group: "ai",
  },
  {
    href: "/settings/collaboration",
    labelKey: "collaboration",
    icon: Bubbles,
    group: "ai",
  },
  {
    href: "/settings/quick-messages",
    labelKey: "quick_messages",
    icon: MessageSquareText,
    group: "ai",
  },
  {
    href: "/settings/terminal",
    labelKey: "terminal",
    icon: SquareTerminal,
    group: "environment",
  },
  {
    href: "/settings/version-control",
    labelKey: "version_control",
    icon: GitBranch,
    group: "environment",
  },
  {
    href: "/settings/browser",
    labelKey: "browser",
    icon: Compass,
    group: "environment",
  },
  {
    href: "/settings/computer-use",
    labelKey: "computer_use",
    icon: MonitorCog,
    group: "environment",
  },
  // CoTeam 的团队管理（#1882）：只有兼管理员的员工和组长看得到，见
  // `settingsNavItemsFor` 的 `teamAdmin`。
  {
    href: "/settings/team-admin",
    labelKey: "team_admin",
    icon: UserCog,
    group: "team",
  },
  {
    href: "/settings/system",
    labelKey: "system",
    icon: Settings,
    group: "maintenance",
  },
  {
    href: "/settings/data",
    labelKey: "data",
    icon: DatabaseBackup,
    group: "maintenance",
  },
  {
    href: "/settings/web-service",
    labelKey: "web_service",
    icon: Globe,
    group: "maintenance",
  },
  {
    href: "/settings/logs",
    labelKey: "logs",
    icon: FileSpreadsheet,
    group: "maintenance",
  },
  // CoTeam 的更新日志：控制面有内容才有，见 `settingsNavItemsFor` 的
  // `changelog`。
  {
    href: "/settings/changelog",
    labelKey: "changelog",
    icon: Newspaper,
    group: "maintenance",
  },
]

interface SettingsShellProps {
  children: ReactNode
}

/**
 * The nav for one runtime. Two entries are runtime-bound: the Web service
 * page configures the server a web client (or a window bound to a server) is
 * already talking to, and there is no such server to configure from inside
 * it; Computer use works in the desktop app alone.
 *
 * The Browser page is deliberately not on that list. Most of what it holds is
 * a desktop browser engine, but site rules, what a server starting in a
 * terminal does and the terminal's link menu all still decide something in a
 * browser session, and that page is the only place they can be set.
 *
 * `mobile`：手机布局（不含桌面版的窄窗口，见 `useHideDesktopOnly`），再去掉
 * 只在电脑上有用的几页（{@link DESKTOP_ONLY_SETTINGS}，#1335）。
 *
 * `teamAdmin`：CoTeam 的 `status` 说「我」是兼管理员或组长（#1882，
 * `canManageTeam`）；不是时没有「团队管理」这一项。
 *
 * `account`：门户模式或在 iOS 壳里（#1986，和账户菜单 `CoworkAccountMenu`
 * 显示的条件一样）；不是时没有「账户」这一项。
 *
 * `updatesManaged`：网页版、更新由管理员管（`updatesMayBeManaged`）；这时
 * 「系统」页是空的，没有这一项。
 *
 * `changelog`：控制面有更新日志的内容（`useHasChangelog`）；没有时没有这一项。
 */
export function settingsNavItemsFor(
  env: TransportEnvironment,
  target: SettingsTarget = settingsTargetFor(env, null, null),
  mobile = false,
  teamAdmin = false,
  account = false,
  updatesManaged = false,
  changelog = false
): SettingsNavItem[] {
  // 规则在 lib/settings-paths.ts：提示里的「设置 → 某页」也问同一个函数
  return SETTINGS_NAV_ITEMS.filter((item) =>
    isSettingsPageListed(
      item.labelKey,
      env,
      target,
      mobile,
      teamAdmin,
      account,
      updatesManaged,
      changelog
    )
  )
}

function normalizePath(path: string): string {
  const noSuffix = path.replace(/\/index\.html$/, "").replace(/\.html$/, "")
  const noTrailingSlash = noSuffix.replace(/\/+$/, "")
  return noTrailingSlash || "/"
}

/**
 * Cowork fork: whether `pathname` is a page the nav leaves out for this
 * runtime. The nav only hides the entry; the route is still there for anyone
 * who types it, so the shell asks the same filter before it mounts the page
 * (`SettingsPageUnavailable`). A route the nav never lists is not hidden.
 */
export function isSettingsPageHidden(
  pathname: string,
  env: TransportEnvironment,
  target: SettingsTarget = settingsTargetFor(env, null, null),
  mobile = false,
  teamAdmin = false,
  account = false,
  updatesManaged = false,
  changelog = false
): boolean {
  const path = normalizePath(pathname)
  return (
    SETTINGS_NAV_ITEMS.some((item) => isNavPage(path, item.href)) &&
    !settingsNavItemsFor(
      env,
      target,
      mobile,
      teamAdmin,
      account,
      updatesManaged,
      changelog
    ).some((item) => isNavPage(path, item.href))
  )
}

function isNavPage(path: string, href: string): boolean {
  return path === href || path.startsWith(`${href}/`)
}

const TEAM_ADMIN_HREF = "/settings/team-admin"
const ACCOUNT_HREF = "/settings/account"
const SYSTEM_HREF = "/settings/system"
const CHANGELOG_HREF = "/settings/changelog"

function isWindowsRuntime(): boolean {
  if (typeof navigator === "undefined") return false
  const platform = navigator.platform.toLowerCase()
  const userAgent = navigator.userAgent.toLowerCase()
  return platform.includes("win") || userAgent.includes("windows")
}

// 只对打开的那一页有用的参数，左侧导航换页时不带走。`focus` 是「打开时
// 滚到哪张卡片」（侧栏 Chrome 面板带 `?focus=chrome`）：带到别的页再点回
// 浏览器页，又会被滚过去（#983）。`tab` 是这一页停在哪个标签，几页都用这个
// 名字，带过去会落到别的页的标签上。
const PAGE_ONLY_PARAMS = ["focus", "tab"]

/** 点了分类、路由一直没落地时，过这么久把选中还给实际的分类（#2740） */
const PENDING_NAV_TIMEOUT_MS = 3000

/** 左侧导航换页时带过去的查询串：保留 `?remoteConnectionId=` 这类整个窗口
 *  都要的，去掉只对当前页有用的。 */
export function settingsNavSearch(search: string): string {
  const params = new URLSearchParams(search)
  for (const name of PAGE_ONLY_PARAMS) params.delete(name)
  const rest = params.toString()
  return rest ? `?${rest}` : ""
}

/** 还没问到这一页有没有：和各设置页自己在读时一个样子 */
function PageReading() {
  const t = useTranslations("Folder.common")
  return (
    <div
      role="status"
      className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
    >
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      {t("loading")}
    </div>
  )
}

export function SettingsShell({ children }: SettingsShellProps) {
  const t = useTranslations("SettingsShell")
  const ct = useCoworkText()
  const pathname = usePathname()
  const router = useRouter()
  const normalizedPathname = normalizePath(pathname)
  const isMobile = useIsMobile()
  const hideDesktopOnly = useHideDesktopOnly()
  const [navOpen, setNavOpen] = useState(false)
  // 设置窗口自己探一次 CoTeam 的 status（#1882）：undefined 是还在探
  const teamAccess = useTeamAdminAccess()
  const teamAdmin = Boolean(teamAccess)
  // 更新日志跟着同一次 status 回来
  const hasChangelog = useHasChangelog()
  const changelogUnseen = useChangelogUnseen()
  const menuHint = useSettingsButtonHint(t("title"), false)
  // 「账户」（#1986）：门户模式或 iOS 壳里才有，和账户菜单的条件一样
  const coworkInfo = useCoworkInfo()
  const coworkInfoLoaded = useCoworkInfoLoaded()
  const iosShell = isIosShell()
  const account = coworkInfo?.portal === true || iosShell
  // 各页「跟着你的账户」的标记画自己名字的首字：谁也不知道时在这里探一次
  useCoworkIdentity(coworkInfo?.portal === true)

  const target = useSettingsTarget()
  const serverLabel = useServerLabel(target)
  // A remote window's settings are titled with the server they edit, so two
  // settings windows side by side tell themselves apart (the native title is
  // set the same way, `open_settings_window`).
  const windowTitle =
    target.kind === "remote"
      ? t("titleWithServer", { server: serverLabel })
      : t("title")

  // Held, not set once: a client-side navigation puts the root layout's
  // metadata title back, and this shell is a layout that stays mounted.
  useDocumentTitle(brandTitle(windowTitle))

  // 点到了、路由还没落地的那一项（#2740）：先显示成选中，不等新页面出来。
  // `from` 是点的时候的路径：路径变了（落地了、或者落到了别处）就不再算，
  // 选中跟着实际的路径走；一直没变（导航没成）就等计时器还回去。
  const [pendingNav, setPendingNav] = useState<{
    href: string
    from: string
  } | null>(null)
  if (pendingNav && pendingNav.from !== normalizedPathname) setPendingNav(null)
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (pendingTimer.current) clearTimeout(pendingTimer.current)
    },
    []
  )

  const navigateTo = useCallback(
    (href: string) => {
      if (typeof window === "undefined") return

      const target = normalizePath(href)
      const current = normalizePath(window.location.pathname)
      if (current === target) {
        setNavOpen(false)
        // 停在「模型供应商」标签时点「智能体」：回到第一个标签，和点标签一样不加
        // 历史。「技能」的标签不跟着地址走，不在这里换。
        const { search } = window.location
        const tab = new URLSearchParams(search).get("tab")
        if (
          target === "/settings/agents" &&
          normalizeAgentsTab(tab) !== "agents"
        ) {
          const first = `${target}${agentsTabSearch(search, "agents")}`
          if (isWindowsRuntime()) window.location.replace(first)
          else router.replace(first)
        }
        return
      }

      setPendingNav({ href: target, from: normalizedPathname })
      if (pendingTimer.current) clearTimeout(pendingTimer.current)
      pendingTimer.current = setTimeout(() => {
        pendingTimer.current = null
        setPendingNav(null)
      }, PENDING_NAV_TIMEOUT_MS)

      // Preserve current query string so the active remote workspace context
      // (`?remoteConnectionId=N`) carries over to sub-pages — without this,
      // navigating from /settings/appearance to /settings/mcp drops the
      // remote id and the next page falls back to the local Tauri backend.
      // 只对当前页有用的参数（`?focus=`）不带过去，见 settingsNavSearch。
      const search = settingsNavSearch(window.location.search)
      const fullTarget = search ? `${target}${search}` : target

      if (isWindowsRuntime()) {
        window.location.assign(fullTarget)
        return
      }

      // 在当前页打开的设置（手机布局、iOS 壳，#2740）：切分类替换当前这一条
      // 历史，「返回」一下就回到打开设置之前的页面，不一层层退回看过的分类。
      // 宽屏另开的设置窗口、桌面版照旧推新历史。
      if (detectEnvironment() !== "tauri" && isMobileLayout())
        router.replace(fullTarget)
      else router.push(fullTarget)
      setNavOpen(false)
    },
    [router, setNavOpen, normalizedPathname]
  )

  const env = detectEnvironment()
  const updatesManaged = updatesMayBeManaged(
    coworkInfo,
    coworkInfoLoaded,
    env === "tauri"
  )
  const filteredNavItems = settingsNavItemsFor(
    env,
    target,
    hideDesktopOnly,
    teamAdmin,
    account,
    updatesManaged,
    hasChangelog
  )
  // 打开设置后把导航里的每一页预取一次（#2740），切分类时不再等下载；
  // 导航里后来多出来的（团队管理、账户）出现时补上，已经预取过的不再取
  const prefetched = useRef<Set<string>>(new Set())
  const navHrefs = filteredNavItems.map((item) => item.href).join("\n")
  const nav = {
    hrefs: new Set(filteredNavItems.map((item) => item.href)),
    go: navigateTo,
  }
  useEffect(() => {
    for (const href of navHrefs.split("\n")) {
      if (!href || prefetched.current.has(href)) continue
      prefetched.current.add(href)
      router.prefetch(href)
    }
  }, [router, navHrefs])
  // status 探完了、更新日志这一项还是不知道：这次没问到（控制面停着、网断了），
  // 不是没有。直接打开那一页时照常放出来，它自己去读：读不到说「没读到」、给重试；
  // 读到是真没有的，它把这一项记成没有（`fetchChangelog`），这里就换成「不可用」。
  // 菜单里不因此多一项。只连本机的桌面版没有控制面可问，不算。
  const changelogUnasked =
    hasChangelog === undefined &&
    teamAccess === null &&
    (env === "web" || target.kind === "remote")
  const pageHidden = isSettingsPageHidden(
    pathname,
    env,
    target,
    hideDesktopOnly,
    teamAdmin,
    account,
    updatesManaged,
    hasChangelog || changelogUnasked
  )
  // 直接打开团队管理、status 还没探回来：先说「正在读」，不闪「不可用」。
  // 「账户」同理：服务器信息还没回来、又不在 iOS 壳里时还不知道是不是门户。
  // 「系统」也是：还不知道更新归谁管。手机上不用等，那边总是没有。
  const pageProbing =
    (teamAccess === undefined &&
      isNavPage(normalizedPathname, TEAM_ADMIN_HREF)) ||
    (hasChangelog === undefined &&
      teamAccess === undefined &&
      isNavPage(normalizedPathname, CHANGELOG_HREF)) ||
    (!account &&
      !coworkInfoLoaded &&
      isNavPage(normalizedPathname, ACCOUNT_HREF)) ||
    (updatesManaged &&
      !coworkInfoLoaded &&
      !hideDesktopOnly &&
      isNavPage(normalizedPathname, SYSTEM_HREF))
  // 「系统」在这里是空的：原来最常来这里换的语言在「外观」，带过去
  const systemMoved = pageHidden && isNavPage(normalizedPathname, SYSTEM_HREF)
  // 只因为是手机才藏的页：说「请在电脑上使用」，不说「这里不可用」
  const pageDesktopOnly =
    pageHidden &&
    !isSettingsPageHidden(
      pathname,
      env,
      target,
      false,
      teamAdmin,
      account,
      false,
      hasChangelog || changelogUnasked
    )

  const changelogHint = ct("changelogHint", { count: String(changelogUnseen) })
  const renderNavItem = (item: SettingsNavItem) => {
    const Icon = item.icon
    const translationKey = `nav.${item.labelKey}` as const
    const activePath =
      pendingNav && pendingNav.from === normalizedPathname
        ? pendingNav.href
        : normalizedPathname
    const active =
      activePath === item.href || activePath.startsWith(`${item.href}/`)
    return (
      <Button
        key={item.href}
        variant={active ? "secondary" : "ghost"}
        size="sm"
        className={cn("w-full justify-start px-2")}
        type="button"
        // 页面上有没保存的改动时先问（技能编辑器）
        onClick={() => leaveWithGuard(() => navigateTo(item.href))}
        aria-current={active ? "page" : undefined}
      >
        {/* 放不下时截断名字，右边的标记留着（西语的「团队管理」比菜单栏宽） */}
        <span className="inline-flex min-w-0 items-center gap-1">
          <Icon className="h-3.5 w-3.5" />
          <span className="truncate">{t(translationKey)}</span>
        </span>
        {item.labelKey === "team_admin" && <ScopeMarkInMenu />}
        {item.labelKey === "changelog" && changelogUnseen > 0 && (
          <span
            data-changelog-dot=""
            role="img"
            aria-label={changelogHint}
            className="ms-auto size-2 shrink-0 rounded-full bg-[var(--st-unread)]"
          />
        )}
      </Button>
    )
  }

  const navContent = (
    <div className="flex min-h-0 flex-1 flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <nav className="space-y-3">
          {SETTINGS_NAV_GROUPS.map((group) => {
            const items = filteredNavItems.filter(
              (item) => item.group === group
            )
            if (items.length === 0) return null
            return (
              <div
                key={group}
                className="space-y-1"
                data-settings-group={group}
              >
                <div className="truncate px-2 pb-1 text-2xs font-medium text-muted-foreground">
                  {t(`group.${group}`)}
                </div>
                {items.map(renderNavItem)}
              </div>
            )
          })}
        </nav>
      </ScrollArea>
    </div>
  )

  return (
    <div className="h-dvh flex flex-col overflow-hidden bg-background text-foreground">
      {/* Liquid Glass: in the settings window only the top toolbar is
          glass (handoff 6.2); the pages under it are content. */}
      <AppTitleBar
        className="lg lg-pane lg-bar z-10 border-b-0 bg-[var(--g-fill)]"
        left={
          isMobile ? (
            <div className="flex items-center gap-1">
              <MobileBackButton />
              <Button
                variant="ghost"
                size="icon"
                className="relative h-8 w-8"
                onClick={() => setNavOpen(true)}
                aria-label={menuHint.label}
              >
                <Menu className="h-4 w-4" />
                {menuHint.dot && <ChangelogDot />}
              </Button>
            </div>
          ) : env === "web" && !iosShell && !wasOpenedInPage() ? (
            // 宽屏网页版（工作区另开的、直接用地址打开的）：返回按钮不显示，
            // 放一个带字的「返回工作区」（#3244）。和左边的菜单一样，页面上有
            // 没保存的改动时先问
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2"
              onClick={() => leaveWithGuard(leaveSettingsToWorkspace)}
            >
              <ChevronLeft className="h-4 w-4" />
              {t("backToWorkspace")}
            </Button>
          ) : (
            // iOS 壳里、在当前页打开过的宽屏也要能回去；桌面版它自己不显示
            <MobileBackButton />
          )
        }
        center={
          <div className="flex min-w-0 items-center gap-2">
            <div className="text-sm font-bold tracking-tight">{t("title")}</div>
            {target.kind === "remote" && (
              <span
                className="inline-flex max-w-64 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs text-muted-foreground"
                title={target.serverUrl}
              >
                <MonitorCloud className="h-3 w-3 shrink-0" />
                <span className="truncate">{serverLabel}</span>
              </span>
            )}
          </div>
        }
      />

      <div className="flex-1 min-h-0 flex">
        {/* Desktop sidebar */}
        {!isMobile && (
          <aside className="flex min-h-0 w-56 shrink-0 flex-col border-r px-2 py-3">
            {navContent}
          </aside>
        )}

        {/* Mobile navigation Drawer. Opts back into press-outside-to-close,
            against the app-wide drawer default: it is navigation, and tapping
            the page it partially covers is how you put it away on a phone. */}
        {isMobile && (
          <Drawer
            open={navOpen}
            onOpenChange={setNavOpen}
            swipeDirection="left"
            disablePointerDismissal={false}
          >
            {/* rem so the nav grows with the zoom level like its own labels do,
                but capped against the viewport: 16.25rem at 150% is 390px, wider
                than the phone this drawer is for. */}
            <DrawerContent
              showCloseButton={false}
              className="w-[min(16.25rem,85vw)] p-3"
            >
              <DrawerTitle className="sr-only">{t("title")}</DrawerTitle>
              {navContent}
            </DrawerContent>
          </Drawer>
        )}

        <section className="flex-1 min-w-0 min-h-0 overflow-hidden">
          {pageProbing ? (
            <PageReading />
          ) : systemMoved ? (
            <SettingsRedirect to="/settings/appearance" />
          ) : pageDesktopOnly ? (
            <DesktopOnlyNotice />
          ) : pageHidden ? (
            <SettingsPageUnavailable managed={env === "web"} />
          ) : (
            <SettingsNavContext.Provider value={nav}>
              {children}
            </SettingsNavContext.Provider>
          )}
        </section>
      </div>
      <AppToaster position="bottom-right" closeButton duration={4000} />
    </div>
  )
}
