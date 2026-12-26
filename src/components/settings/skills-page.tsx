"use client"

// 设置 → 技能：原来的「技能」和「技能包」合成的一页。「内置技能」是四套内置技能
// 的开关；「我自己的」是自己做的、智能体目录和文件夹里的，合成一个列表。

import { useCallback, useEffect, useRef, useState } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import {
  ChevronDown,
  FolderOpen,
  ListChecks,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react"

import { BuiltinSkills } from "@/components/settings/builtin-skills"
import {
  MySkills,
  type MySkillsActions,
  type OpenMySkill,
} from "@/components/settings/my-skills"
import { ScopeMarkLine } from "@/components/settings/scope-mark"
import {
  SkillNoticeArea,
  useSkillNotice,
} from "@/components/settings/skill-notice"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useAfterMenu } from "@/hooks/use-after-menu"
import { useIsMobile } from "@/hooks/use-mobile"
import { expertsOpenCentralDir } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { leaveWithGuard } from "@/lib/leave-guard"
import { revealPath } from "@/lib/reveal-path"
import {
  normalizeSkillGroup,
  normalizeSkillParam,
  normalizeSkillsTab,
  type SkillsTab,
} from "@/lib/skills-routes"

// Tabs 自带的选中样式用的是 `data-active:`，Radix 给的是
// `data-state="active"`，所以选中的样子要在这里再写一遍。
const TRIGGER_ACTIVE =
  "data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm"

export function SkillsPage() {
  return (
    <SkillNoticeArea>
      <SkillsPageBody />
    </SkillNoticeArea>
  )
}

function SkillsPageBody() {
  const t = useTranslations("SkillsPage")
  const tNav = useTranslations("SettingsShell")
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const isMobile = useIsMobile()
  const afterMenu = useAfterMenu()
  const { notify, clear: clearNotice } = useSkillNotice()

  // 界面以本地状态为准（Windows 上整页跳转时也能切），地址里的 `?tab=`
  // 只是跟着记一下，打开时读一次。
  const [tab, setTab] = useState<SkillsTab>(() =>
    normalizeSkillsTab(searchParams.get("tab"))
  )
  const [search, setSearch] = useState("")
  // 手机上搜索是一个图标，点开占满一行；收起时把搜的字清掉，免得列表还筛着却
  // 看不出来
  const [searchOpen, setSearchOpen] = useState(false)
  const searchButtonRef = useRef<HTMLButtonElement | null>(null)
  const refocusSearchButton = useRef(false)
  const closeSearch = useCallback(() => {
    refocusSearchButton.current = true
    setSearch("")
    setSearchOpen(false)
  }, [])
  useEffect(() => {
    if (searchOpen || !refocusSearchButton.current) return
    refocusSearchButton.current = false
    searchButtonRef.current?.focus()
  }, [searchOpen])
  // 打开时要滚到的位置只认进来那一刻的地址
  const [focus] = useState(() => ({
    group: normalizeSkillGroup(searchParams.get("group")),
    skill: normalizeSkillParam(searchParams.get("skill")),
  }))

  // 切到「我自己的」时要打开的那一个
  const [openMine, setOpenMine] = useState<OpenMySkill | null>(() =>
    tab === "mine" && focus.skill ? { id: focus.skill, mode: "view" } : null
  )

  // 当前显示的那一块把自己的操作登记到这里，右上角的按钮调它
  const refreshBuiltinRef = useRef<(() => void) | null>(null)
  const registerBuiltinRefresh = useCallback((fn: () => void) => {
    refreshBuiltinRef.current = fn
  }, [])
  const mineRef = useRef<MySkillsActions | null>(null)
  const registerMine = useCallback((actions: MySkillsActions) => {
    mineRef.current = actions
  }, [])

  const showTab = useCallback(
    (value: SkillsTab, open: OpenMySkill | null = null) => {
      setTab(value)
      setOpenMine(open)
      clearNotice()
      // 其他参数（特别是 remoteConnectionId）原样留着
      const params = new URLSearchParams(searchParams.toString())
      params.set("tab", value)
      params.delete("group")
      params.delete("skill")
      router.replace(`${pathname}?${params.toString()}`)
    },
    [router, pathname, searchParams, clearNotice]
  )
  const handleTabChange = useCallback(
    // 有没保存的改动时先问
    (next: string) => leaveWithGuard(() => showTab(normalizeSkillsTab(next))),
    [showTab]
  )
  const handleOpenMine = useCallback(
    (id: string, mode: "view" | "edit" = "view") => {
      // 内置那边搜的字带过去会把它筛掉
      setSearch("")
      setSearchOpen(false)
      showTab("mine", { id, mode })
    },
    [showTab]
  )

  // 四套内置技能和自定义技能都在同一个中央目录（~/.codeg/skills）
  const handleOpenCentralDir = useCallback(async () => {
    try {
      await revealPath(await expertsOpenCentralDir())
    } catch (err) {
      notify({
        tone: "error",
        title: t("openFolderFailed"),
        description: toErrorMessage(err),
      })
    }
  }, [t, notify])

  const refresh = () =>
    tab === "builtin"
      ? refreshBuiltinRef.current?.()
      : mineRef.current?.refresh()
  const searchRow = isMobile && (searchOpen || search !== "")

  return (
    <div className="flex h-full flex-col p-3 md:p-4">
      <ScopeMarkLine kind="account" className="shrink-0 items-center pb-3">
        <h2 className="text-base font-semibold">{tNav("nav.skills")}</h2>
      </ScopeMarkLine>

      <Tabs
        value={tab}
        onValueChange={handleTabChange}
        className="flex min-h-0 flex-1 flex-col"
      >
        {searchRow ? (
          <div className="flex shrink-0 items-center gap-2 pb-3">
            <Input
              autoFocus
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") closeSearch()
              }}
              placeholder={t("search")}
              aria-label={t("search")}
              // 右边已经有一个「×」，浏览器自带的那个不要
              className="min-w-0 flex-1 [&::-webkit-search-cancel-button]:hidden"
            />
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("closeSearch")}
              onClick={closeSearch}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        ) : (
          // 很窄又是长译文时，右边那几个按钮整组换到下一行，不出屏
          <div className="flex shrink-0 flex-wrap items-center gap-2 pb-3">
            <TabsList className="w-fit shrink-0">
              <TabsTrigger value="builtin" className={TRIGGER_ACTIVE}>
                {t("tabs.builtin")}
              </TabsTrigger>
              <TabsTrigger value="mine" className={TRIGGER_ACTIVE}>
                {t("tabs.mine")}
              </TabsTrigger>
            </TabsList>
            <div className="flex flex-1 items-center justify-end gap-2">
              {isMobile ? (
                <Button
                  ref={searchButtonRef}
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("search")}
                  onClick={() => setSearchOpen(true)}
                >
                  <Search className="h-3.5 w-3.5" />
                </Button>
              ) : (
                <Input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("search")}
                  aria-label={t("search")}
                  className="min-w-0 max-w-xs flex-1"
                />
              )}
              {tab === "mine" && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size={isMobile ? "icon-sm" : "sm"}
                      aria-label={t("mine.new")}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {!isMobile && (
                        <>
                          {t("mine.new")}
                          <ChevronDown className="h-3.5 w-3.5" />
                        </>
                      )}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    onCloseAutoFocus={afterMenu.onCloseAutoFocus}
                  >
                    <DropdownMenuItem
                      onSelect={() =>
                        afterMenu.run(() => mineRef.current?.create())
                      }
                    >
                      {t("mine.newSkill")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() =>
                        afterMenu.run(() => mineRef.current?.importFromDisk())
                      }
                    >
                      {t("mine.importDisk")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() =>
                        afterMenu.run(() => mineRef.current?.importFromAgent())
                      }
                    >
                      {t("mine.importAgent")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {!isMobile && (
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("refresh")}
                  title={t("refresh")}
                  onClick={refresh}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="outline"
                    aria-label={t("more")}
                    title={t("more")}
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {isMobile && (
                    <DropdownMenuItem onSelect={refresh}>
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t("refresh")}
                    </DropdownMenuItem>
                  )}
                  {tab === "mine" && (
                    <DropdownMenuItem
                      onSelect={() => mineRef.current?.select()}
                    >
                      <ListChecks className="h-3.5 w-3.5" />
                      {t("mine.select")}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    onSelect={() => void handleOpenCentralDir()}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {t("openCentralDir")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        )}

        <TabsContent
          value="builtin"
          className="mt-0 flex min-h-0 flex-1 flex-col"
        >
          <BuiltinSkills
            search={search}
            focusGroup={focus.group}
            focusSkill={focus.skill}
            onRegisterRefresh={registerBuiltinRefresh}
            onOpenMine={handleOpenMine}
          />
        </TabsContent>

        <TabsContent value="mine" className="mt-0 flex min-h-0 flex-1 flex-col">
          <MySkills
            search={search}
            openSkill={openMine}
            onRegisterActions={registerMine}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}
