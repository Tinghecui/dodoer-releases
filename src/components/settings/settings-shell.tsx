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
  Bot,
  BookOpenText,
  Boxes,
  ChevronLeft,
  Bubbles,
  Compass,
  FileSpreadsheet,
  GitBranch,
  Globe,
  Keyboard,
  Menu,
  MonitorCloud,
  MessageSquareText,
  MonitorCog,
  SendHorizontal,
  Palette,
  PlugZap,
  Server,
  Settings,
  SlidersHorizontal,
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
import { useTeamAdminAccess } from "@/lib/cowork/admin"
import {
  askComputerServed,
  subscribeComputerServed,
} from "@/lib/computer/computer-api"
import { useCoworkInfo, useCoworkInfoLoaded } from "@/lib/cowork/info"
import { brandTitle } from "@/lib/cowork/brand"
import { useDocumentTitle } from "@/lib/cowork/document-title"
import {
  hasServerSettings,
  settingsTargetFor,
  type SettingsScope,
  type SettingsTarget,
} from "@/lib/settings-scope"
import {
  useAppLabel,
  useServerLabel,
  useSettingsTarget,
} from "@/components/settings/settings-scope"

interface SettingsNavItem {
  href: string
  labelKey:
    | "account"
    | "general"
    | "appearance"
    | "agents"
    | "model_providers"
    | "mcp"
    | "skills"
    | "skill_packs"
    | "collaboration"
    | "team_admin"
    | "browser"
    | "computer_use"
    | "quick_messages"
    | "shortcuts"
    | "version_control"
    | "chat_channels"
    | "system"
    | "web_service"
    | "logs"
  icon: ComponentType<{ className?: string }>
  scope: SettingsScope
}

// Filed by where a page's settings are kept (`lib/settings-scope.ts`): this
// computer's app first, then the daemon the window talks to. The nav shows
// the two groups under their own headings, in this order.
const SETTINGS_NAV_ITEMS: SettingsNavItem[] = [
  // CoTeam 的账户和 iOS 壳里的服务器管理（#1986）：只在门户模式或 iOS 壳里
  // 有，见 `settingsNavItemsFor` 的 `account`。
  {
    href: "/settings/account",
    labelKey: "account",
    icon: UserRound,
    scope: "app",
  },
  {
    href: "/settings/appearance",
    labelKey: "appearance",
    icon: Palette,
    scope: "app",
  },
  {
    href: "/settings/general",
    labelKey: "general",
    icon: SlidersHorizontal,
    scope: "app",
  },
  {
    href: "/settings/shortcuts",
    labelKey: "shortcuts",
    icon: Keyboard,
    scope: "app",
  },
  {
    href: "/settings/browser",
    labelKey: "browser",
    icon: Compass,
    scope: "app",
  },
  {
    href: "/settings/computer-use",
    labelKey: "computer_use",
    icon: MonitorCog,
    scope: "app",
  },
  {
    href: "/settings/system",
    labelKey: "system",
    icon: Settings,
    scope: "app",
  },
  {
    href: "/settings/agents",
    labelKey: "agents",
    icon: Bot,
    scope: "server",
  },
  {
    href: "/settings/model-providers",
    labelKey: "model_providers",
    icon: Server,
    scope: "server",
  },
  {
    href: "/settings/mcp",
    labelKey: "mcp",
    icon: PlugZap,
    scope: "server",
  },
  {
    href: "/settings/skills",
    labelKey: "skills",
    icon: BookOpenText,
    scope: "server",
  },
  {
    href: "/settings/skill-packs",
    labelKey: "skill_packs",
    icon: Boxes,
    scope: "server",
  },
  {
    href: "/settings/collaboration",
    labelKey: "collaboration",
    icon: Bubbles,
    scope: "server",
  },
  // CoTeam 的团队管理（#1882）：只有兼管理员的员工和组长看得到，见
  // `settingsNavItemsFor` 的 `teamAdmin`。
  {
    href: "/settings/team-admin",
    labelKey: "team_admin",
    icon: UserCog,
    scope: "server",
  },
  {
    href: "/settings/quick-messages",
    labelKey: "quick_messages",
    icon: MessageSquareText,
    scope: "server",
  },
  {
    href: "/settings/chat-channels",
    labelKey: "chat_channels",
    icon: SendHorizontal,
    scope: "server",
  },
  {
    href: "/settings/version-control",
    labelKey: "version_control",
    icon: GitBranch,
    scope: "server",
  },
  {
    href: "/settings/web-service",
    labelKey: "web_service",
    icon: Globe,
    scope: "server",
  },
  {
    href: "/settings/logs",
    labelKey: "logs",
    icon: FileSpreadsheet,
    scope: "server",
  },
]

// 只在电脑上有用的设置页（#1335）：手机布局下导航不列，直接打开地址时显示
// 「请在电脑上使用」。
const DESKTOP_ONLY_SETTINGS: ReadonlySet<SettingsNavItem["labelKey"]> = new Set(
  ["shortcuts", "computer_use", "web_service", "browser"]
)

interface SettingsShellProps {
  children: ReactNode
}

/**
 * The nav for one runtime. Only one entry is runtime-bound: the Web service
 * page configures the server a web client is already talking to, and there is
 * no such server to configure from inside it.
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
 * `computerUse`：网页版的服务器有没有开放电脑操作（#3495）。没开放时网页版
 * 没有「电脑操作」这一项；桌面版不看它。
 */
export function settingsNavItemsFor(
  env: TransportEnvironment,
  target: SettingsTarget = settingsTargetFor(env, null, null),
  mobile = false,
  teamAdmin = false,
  account = false,
  computerUse = true
): SettingsNavItem[] {
  return SETTINGS_NAV_ITEMS.filter(
    (item) =>
      !(item.labelKey === "web_service" && env === "web") &&
      !(item.labelKey === "computer_use" && env === "web" && !computerUse) &&
      !(item.labelKey === "team_admin" && !teamAdmin) &&
      !(item.labelKey === "account" && !account) &&
      !(mobile && DESKTOP_ONLY_SETTINGS.has(item.labelKey)) &&
      // An app running without a local daemon (`CODEG_DESKTOP_DAEMON=
      // client`): only the app's own pages are anyone's settings there.
      (item.scope === "app" || hasServerSettings(target))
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
  computerUse = true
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
      computerUse
    ).some((item) => isNavPage(path, item.href))
  )
}

function isNavPage(path: string, href: string): boolean {
  return path === href || path.startsWith(`${href}/`)
}

const TEAM_ADMIN_HREF = "/settings/team-admin"
const ACCOUNT_HREF = "/settings/account"
const COMPUTER_USE_HREF = "/settings/computer-use"

function isWindowsRuntime(): boolean {
  if (typeof navigator === "undefined") return false
  const platform = navigator.platform.toLowerCase()
  const userAgent = navigator.userAgent.toLowerCase()
  return platform.includes("win") || userAgent.includes("windows")
}

// 只对打开的那一页有用的参数，左侧导航换页时不带走。`focus` 是「打开时
// 滚到哪张卡片」（侧栏 Chrome 面板带 `?focus=chrome`）：带到别的页再点回
// 浏览器页，又会被滚过去（#983）。
const PAGE_ONLY_PARAMS = ["focus"]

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

export function SettingsShell({ children }: SettingsShellProps) {
  const t = useTranslations("SettingsShell")
  const pathname = usePathname()
  const router = useRouter()
  const normalizedPathname = normalizePath(pathname)
  const isMobile = useIsMobile()
  const hideDesktopOnly = useHideDesktopOnly()
  const [navOpen, setNavOpen] = useState(false)
  // 设置窗口自己探一次 CoTeam 的 status（#1882）：undefined 是还在探
  const teamAccess = useTeamAdminAccess()
  const teamAdmin = Boolean(teamAccess)
  // 「账户」（#1986）：门户模式或 iOS 壳里才有，和账户菜单的条件一样
  const coworkInfo = useCoworkInfo()
  const coworkInfoLoaded = useCoworkInfoLoaded()
  const iosShell = isIosShell()
  const account = coworkInfo?.portal === true || iosShell

  const target = useSettingsTarget()
  const serverLabel = useServerLabel(target)
  const appLabel = useAppLabel(target)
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
  // 「电脑操作」（#3495）：门户模式的网页版，服务器没开放电脑操作时不列。
  // 只在门户网页版问服务器；null 是还没问完（问不通算没开放），重连后
  // 服务器改了口径时跟着变。
  const askComputer = env === "web" && account
  const [computerServed, setComputerServed] = useState<boolean | null>(null)
  useEffect(() => {
    if (!askComputer) return
    let live = true
    const update = () =>
      void askComputerServed().then((available) => {
        if (live) setComputerServed(available)
      })
    update()
    const unsubscribe = subscribeComputerServed(update)
    return () => {
      live = false
      unsubscribe()
    }
  }, [askComputer])
  // 网页版、服务器信息还没回来（又不在 iOS 壳里）时还不知道是不是门户，
  // 门户网页版还没问完服务器时也不知道开没开放：先不列、不挂这一页，
  // 免得先闪出来再拿掉（打开了的服务器问完再出现）。
  const computerPending =
    env === "web" &&
    ((!account && !coworkInfoLoaded) ||
      (askComputer && computerServed === null))
  const computerUse =
    !computerPending && (!askComputer || computerServed === true)
  const filteredNavItems = settingsNavItemsFor(
    env,
    target,
    hideDesktopOnly,
    teamAdmin,
    account,
    computerUse
  )
  // 打开设置后把导航里的每一页预取一次（#2740），切分类时不再等下载；
  // 导航里后来多出来的（团队管理、账户）出现时补上，已经预取过的不再取
  const prefetched = useRef<Set<string>>(new Set())
  const navHrefs = filteredNavItems.map((item) => item.href).join("\n")
  useEffect(() => {
    for (const href of navHrefs.split("\n")) {
      if (!href || prefetched.current.has(href)) continue
      prefetched.current.add(href)
      router.prefetch(href)
    }
  }, [router, navHrefs])
  const pageHidden = isSettingsPageHidden(
    pathname,
    env,
    target,
    hideDesktopOnly,
    teamAdmin,
    account,
    computerUse
  )
  // 直接打开团队管理、status 还没探回来：先什么都不画，不闪「不可用」。
  // 「账户」同理：服务器信息还没回来、又不在 iOS 壳里时还不知道是不是门户。
  const pageProbing =
    (teamAccess === undefined &&
      isNavPage(normalizedPathname, TEAM_ADMIN_HREF)) ||
    (!account &&
      !coworkInfoLoaded &&
      isNavPage(normalizedPathname, ACCOUNT_HREF)) ||
    // 电脑操作同理：服务器信息或开没开放还没回话时不挂这一页、不闪「不可用」
    (computerPending && isNavPage(normalizedPathname, COMPUTER_USE_HREF))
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
      computerUse
    )
  const navGroups: { scope: SettingsScope; label: string }[] = [
    { scope: "app", label: appLabel },
    { scope: "server", label: serverLabel },
  ]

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
        onClick={() => navigateTo(item.href)}
        aria-current={active ? "page" : undefined}
      >
        <span className="inline-flex items-center gap-1">
          <Icon className="h-3.5 w-3.5" />
          {t(translationKey)}
        </span>
      </Button>
    )
  }

  const navContent = (
    <div className="flex min-h-0 flex-1 flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <nav className="space-y-3">
          {navGroups.map((group) => {
            const items = filteredNavItems.filter(
              (item) => item.scope === group.scope
            )
            if (items.length === 0) return null
            return (
              <div
                key={group.scope}
                className="space-y-1"
                data-settings-scope={group.scope}
              >
                <div
                  className="truncate px-2 pb-1 text-2xs font-medium text-muted-foreground"
                  title={
                    group.scope === "server" && target.kind === "remote"
                      ? target.serverUrl
                      : undefined
                  }
                >
                  {group.label}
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
                className="h-8 w-8"
                onClick={() => setNavOpen(true)}
              >
                <Menu className="h-4 w-4" />
              </Button>
            </div>
          ) : env === "web" && !iosShell && !wasOpenedInPage() ? (
            // 宽屏网页版（工作区另开的、直接用地址打开的）：返回按钮不显示，
            // 放一个带字的「返回工作区」（#3244）
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2"
              onClick={leaveSettingsToWorkspace}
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
          {pageProbing ? null : pageDesktopOnly ? (
            <DesktopOnlyNotice />
          ) : pageHidden ? (
            <SettingsPageUnavailable managed={env === "web"} />
          ) : (
            children
          )}
        </section>
      </div>
      <AppToaster position="bottom-right" closeButton duration={4000} />
    </div>
  )
}
