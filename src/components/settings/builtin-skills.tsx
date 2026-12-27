"use client"

// 设置 → 技能 →「内置技能」：四套内置技能（代码开发、科学研究、日常办公、
// 界面）排在一页里。一行一个技能、一个开关，开关作用在「在用的智能体」上
// （lib/skill-agents.ts）；点行尾的箭头按智能体细分。

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  LayoutDashboard,
  Loader2,
  MoreHorizontal,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { SettingNote } from "@/components/shared/setting-card"
import {
  CopySkillDialog,
  type CopySkillRequest,
} from "@/components/settings/copy-skill-dialog"
import { SettingsLoadError } from "@/components/settings/settings-load-error"
import { SkillMarkdown } from "@/components/settings/skill-markdown"
import {
  useSkillNotice,
  type SkillNotice,
} from "@/components/settings/skill-notice"
import {
  AgentIcons,
  AgentMark,
  LinkedSkillRow,
  SkillBadge,
  SWITCH_COL,
  TAIL_COL,
} from "@/components/settings/skill-rows"
import { SkillSwitch } from "@/components/settings/skill-switch"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useAfterMenu } from "@/hooks/use-after-menu"
import { useAskPlace, useAskTurn } from "@/hooks/use-ask-turn"
import { useLatestCall } from "@/hooks/use-latest-call"
import { useOfficecliInstallStream } from "@/hooks/use-officecli-install-stream"
import { useReturnFocus } from "@/hooks/use-return-focus"
import { useSkillAgents } from "@/hooks/use-skill-agents"
import { useSkillLinkOps } from "@/hooks/use-skill-link-ops"
import {
  useSkillPack,
  type Pack,
  type PackApi,
  type PackSkill,
} from "@/hooks/use-skill-pack"
import {
  customList,
  expertsApplyLinks,
  expertsList,
  expertsListAllInstallStatuses,
  expertsReadContent,
  generativeUiApplyLinks,
  generativeUiListAllInstallStatuses,
  generativeUiReadContent,
  generativeUiSkillInfo,
  officecliDetect,
  officecliInstall,
  officecliListSkills,
  officecliSkillApplyLinks,
  officecliSkillListAllInstallStatuses,
  officecliSkillReadContent,
  officecliSyncSkills,
  officecliUninstall,
  scienceApplyLinks,
  scienceList,
  scienceListAllInstallStatuses,
  scienceReadContent,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { getExpertIcon, pickLocalized } from "@/lib/expert-presentation"
import { joinNames } from "@/lib/join-names"
import { copyIdFor, latestBackupId } from "@/lib/my-skills"
import { getOfficeSkillIcon } from "@/lib/office-skill-icons"
import {
  loadOfficeAutoPreview,
  saveOfficeAutoPreview,
} from "@/lib/office-preview-prefs"
import { getScienceIcon } from "@/lib/science-presentation"
import { parseYamlFrontMatter } from "@/lib/skill-frontmatter"
import {
  computeLinkDelta,
  skillSwitchState,
  skillToggleOps,
  type DeltaTarget,
  type SwitchMode,
} from "@/lib/skill-links"
import type { SkillGroupKey } from "@/lib/skills-routes"
import type { CustomSkillItem, LinkOp, OfficecliInfo } from "@/lib/types"
import { randomUUID } from "@/lib/utils"

// ─── OfficeCLI（办公那一组标题上的安装、同步、卸载） ────────────────────

function useOfficecli(
  onSkillsChanged: () => Promise<void>,
  notify: (notice: SkillNotice) => void
) {
  const t = useTranslations("OfficeToolsSettings")
  const [info, setInfo] = useState<OfficecliInfo | null>(null)
  const [detecting, setDetecting] = useState(true)
  const [installing, setInstalling] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [autoPreview, setAutoPreview] = useState(() => loadOfficeAutoPreview())
  const stream = useOfficecliInstallStream()
  const beginDetect = useLatestCall()

  const detect = useCallback(async () => {
    const current = beginDetect()
    setDetecting(true)
    try {
      const result = await officecliDetect()
      if (current()) setInfo(result)
    } catch {
      if (current()) setInfo(null)
    } finally {
      if (current()) setDetecting(false)
    }
  }, [beginDetect])

  useEffect(() => {
    detect().catch(() => {})
  }, [detect])

  // 安装日志的订阅跟着页面走
  useEffect(() => {
    return () => stream.reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const reportSync = useCallback(
    (report: { synced: number; errors: string[] }, quietOnSuccess: boolean) => {
      if (report.errors.length > 0) {
        notify({
          tone: "error",
          title: t("toasts.syncPartial", {
            synced: report.synced,
            errors: report.errors.length,
          }),
          description: report.errors.slice(0, 2).join("\n"),
        })
      } else if (!quietOnSuccess) {
        notify({
          tone: "success",
          title: t("toasts.syncSuccess", { synced: report.synced }),
        })
      }
    },
    [t, notify]
  )

  const install = useCallback(async () => {
    setInstalling(true)
    // 先订阅日志再开始装，前几行才不会漏
    const taskId = randomUUID()
    await stream.start(taskId)
    try {
      setInfo(await officecliInstall(taskId))
      reportSync(await officecliSyncSkills(), true)
      await onSkillsChanged()
    } catch (err) {
      notify({
        tone: "error",
        title: t("toasts.installFailed"),
        description: toErrorMessage(err),
      })
      // 可能装上了但跑不起来：重新探测，显示真实状态
      await detect()
    } finally {
      setInstalling(false)
    }
  }, [t, notify, stream, reportSync, onSkillsChanged, detect])

  const sync = useCallback(async () => {
    setSyncing(true)
    try {
      const report = await officecliSyncSkills()
      await onSkillsChanged()
      reportSync(report, false)
    } catch (err) {
      notify({
        tone: "error",
        title: t("toasts.syncFailed"),
        description: toErrorMessage(err),
      })
    } finally {
      setSyncing(false)
    }
  }, [t, notify, reportSync, onSkillsChanged])

  const uninstall = useCallback(async () => {
    try {
      setInfo(await officecliUninstall())
      await onSkillsChanged()
    } catch (err) {
      notify({
        tone: "error",
        title: t("toasts.uninstallFailed"),
        description: toErrorMessage(err),
      })
    }
  }, [t, notify, onSkillsChanged])

  const toggleAutoPreview = useCallback((next: boolean) => {
    setAutoPreview(next)
    saveOfficeAutoPreview(next)
  }, [])

  return {
    info,
    detecting,
    installing,
    syncing,
    autoPreview,
    toggleAutoPreview,
    stream,
    detect,
    install,
    sync,
    uninstall,
  }
}

// ─── 小件 ───────────────────────────────────────────────────────────────

/** OfficeCLI 自己报的版本有时带着名字，不要写成两遍 */
function officecliLabel(version: string): string {
  return `OfficeCLI ${version.replace(/^officecli\s+/i, "")}`
}

type ConfirmState =
  | { kind: "disable"; group: SkillGroupKey; ops: LinkOp[] }
  | { kind: "uninstall" }
  | null

export interface BuiltinSkillsProps {
  search: string
  /** 打开时滚到并展开的那一组（旧地址、`?group=`） */
  focusGroup?: SkillGroupKey | null
  /** 打开时滚到并展开的那个技能（`?skill=`，首页「去处理」） */
  focusSkill?: string | null
  /** 页面右上角的「刷新」拿这个函数 */
  onRegisterRefresh?: (refresh: () => void) => void
  /** 去「我自己的」里打开一个技能（改过的那份备份、刚复制出来的一份） */
  onOpenMine?: (skillId: string, mode?: "view" | "edit") => void
}

export function BuiltinSkills({
  search,
  focusGroup = null,
  focusSkill = null,
  onRegisterRefresh,
  onOpenMine,
}: BuiltinSkillsProps) {
  const t = useTranslations("SkillsPage")
  const tExperts = useTranslations("ExpertsSettings")
  const tScience = useTranslations("ScienceSettings")
  const tOffice = useTranslations("OfficeToolsSettings")
  const tUi = useTranslations("GenerativeUiSettings")
  const locale = useLocale()
  const { notify } = useSkillNotice()

  const agents = useSkillAgents()
  const { inUse, inUseTypes, claudeNote, reload: loadAgents } = agents

  // ── 四套技能 ──
  const codingApi = useMemo<PackApi>(
    () => ({
      list: async () =>
        (await expertsList()).map((e, index) => ({
          id: e.metadata.id,
          name: pickLocalized(e.metadata.display_name, locale) || e.metadata.id,
          description: pickLocalized(e.metadata.description, locale),
          icon: getExpertIcon(e.metadata.icon),
          ready: true,
          modified: e.user_modified,
          badge: e.user_modified
            ? { label: tExperts("badges.userModified"), tone: "amber" }
            : undefined,
          order: (e.metadata.sort_order ?? 0) * 1000 + index,
        })),
      statuses: expertsListAllInstallStatuses,
      apply: expertsApplyLinks,
      content: expertsReadContent,
    }),
    [locale, tExperts]
  )
  const scienceApi = useMemo<PackApi>(
    () => ({
      list: async () =>
        (await scienceList()).map((s, index) => ({
          id: s.metadata.id,
          name: pickLocalized(s.metadata.display_name, locale) || s.metadata.id,
          description: pickLocalized(s.metadata.description, locale),
          icon: getScienceIcon(s.metadata.icon),
          ready: true,
          // 行内只留一个标记：改过的优先，其次要密钥，再次可能要环境
          modified: s.user_modified,
          badge: s.user_modified
            ? { label: tScience("badges.userModified"), tone: "amber" }
            : s.metadata.needs_key
              ? { label: tScience("badges.needsKey"), tone: "amber" }
              : s.metadata.needs_env
                ? { label: tScience("badges.needsSetup"), tone: "muted" }
                : undefined,
          order: (s.metadata.sort_order ?? 0) * 1000 + index,
        })),
      statuses: scienceListAllInstallStatuses,
      apply: scienceApplyLinks,
      content: scienceReadContent,
    }),
    [locale, tScience]
  )
  // 没同步的办公技能磁盘上没有 SKILL.md：详情里给空的，不报错
  const officeReadyRef = useRef<Set<string>>(new Set())
  const officeApi = useMemo<PackApi>(
    () => ({
      list: async () => {
        const list = await officecliListSkills()
        officeReadyRef.current = new Set(
          list.filter((s) => s.installedCentrally).map((s) => s.id)
        )
        return list.map((s, index) => ({
          id: s.id,
          name: pickLocalized(s.displayName, locale) || s.id,
          description: pickLocalized(s.description, locale),
          icon: getOfficeSkillIcon(s.icon),
          ready: s.installedCentrally,
          badge: s.installedCentrally
            ? undefined
            : { label: tOffice("badges.notSynced"), tone: "muted" },
          order: (s.sortOrder ?? 0) * 1000 + index,
        }))
      },
      statuses: officecliSkillListAllInstallStatuses,
      apply: officecliSkillApplyLinks,
      content: (skillId) =>
        officeReadyRef.current.has(skillId)
          ? officecliSkillReadContent(skillId)
          : Promise.resolve(""),
    }),
    [locale, tOffice]
  )
  const uiApi = useMemo<PackApi>(
    () => ({
      list: async () => {
        const info = await generativeUiSkillInfo()
        return [
          {
            id: info.id,
            name: tUi("skillName"),
            description: tUi("skillDescription"),
            icon: LayoutDashboard,
            // 用户自己的同名技能占着名字：改名之前启用不了
            ready: !info.conflict,
            nameTaken: info.conflict,
            badge: info.conflict
              ? { label: tUi("badges.nameTaken"), tone: "amber" }
              : undefined,
            order: 0,
          },
        ]
      },
      statuses: generativeUiListAllInstallStatuses,
      apply: generativeUiApplyLinks,
      content: () => generativeUiReadContent(),
    }),
    [tUi]
  )

  const coding = useSkillPack(codingApi)
  const science = useSkillPack(scienceApi)
  const office = useSkillPack(officeApi)
  const ui = useSkillPack(uiApi)
  const packs: Record<SkillGroupKey, Pack> = useMemo(
    () => ({ coding, science, office, ui }),
    [coding, science, office, ui]
  )
  const officecli = useOfficecli(office.reload, notify)

  // 中央目录里自己的技能：「用户修改过」要找到备份，复制时要让开已有的名字。
  // 读不出来不影响这一页，只是标记点不了
  const [library, setLibrary] = useState<CustomSkillItem[]>([])
  const loadLibrary = useCallback(async () => {
    try {
      setLibrary(await customList())
    } catch (err) {
      console.warn("[BuiltinSkills] custom skills not loaded:", err)
    }
  }, [])
  useEffect(() => {
    void Promise.resolve().then(loadLibrary)
  }, [loadLibrary])
  const [copying, setCopying] = useState<CopySkillRequest | null>(null)

  const reloadCoding = coding.reload
  const reloadScience = science.reload
  const reloadOffice = office.reload
  const reloadUi = ui.reload
  const detectOfficecli = officecli.detect
  const refreshAll = useCallback(() => {
    void loadAgents()
    void loadLibrary()
    void reloadCoding()
    void reloadScience()
    void reloadOffice()
    void reloadUi()
    void detectOfficecli()
  }, [
    loadAgents,
    loadLibrary,
    reloadCoding,
    reloadScience,
    reloadOffice,
    reloadUi,
    detectOfficecli,
  ])
  useEffect(() => {
    onRegisterRefresh?.(refreshAll)
  }, [onRegisterRefresh, refreshAll])

  // ── 展开、折叠 ──
  // 默认都收起，一眼看全四组；带着 `?group=` / `?skill=` 进来的才展开那一组
  const [openGroups, setOpenGroups] = useState<Set<SkillGroupKey>>(
    () => new Set(focusGroup ? [focusGroup] : [])
  )
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const toggleIn = <T,>(set: Set<T>, value: T): Set<T> => {
    const next = new Set(set)
    if (next.has(value)) next.delete(value)
    else next.add(value)
    return next
  }

  // `?group=` / `?skill=`：数据到了以后展开并滚过去，只做一次
  const focusedRef = useRef(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (focusedRef.current || (!focusGroup && !focusSkill)) return
    let group = focusGroup
    if (focusSkill) {
      const found = (Object.keys(packs) as SkillGroupKey[]).find((key) =>
        packs[key].skills.some((s) => s.id === focusSkill)
      )
      if (!found) {
        // 还有没读完的就再等等
        if (Object.values(packs).some((p) => p.loading)) return
      } else {
        group = found
      }
    }
    if (!group) return
    focusedRef.current = true
    const target = group
    const skill = focusSkill
    requestAnimationFrame(() => {
      setOpenGroups((prev) => new Set(prev).add(target))
      if (skill) setExpanded((prev) => new Set(prev).add(skill))
      requestAnimationFrame(() => {
        const selector = skill
          ? `[data-skill-row="${CSS.escape(skill)}"]`
          : `[data-skill-group="${target}"]`
        rootRef.current
          ?.querySelector<HTMLElement>(selector)
          ?.scrollIntoView?.({ block: "start" })
      })
    })
  }, [focusGroup, focusSkill, packs])

  // ── 发操作 ──
  const [confirm, setConfirm] = useState<ConfirmState>(null)
  // 和「我自己的」那边的确认一样：刚出来时连点的不算
  const confirmOpen = useAskTurn(confirm !== null) && confirm !== null
  const { place: confirmPlace } = useAskPlace(confirmOpen)
  const afterMenu = useAfterMenu()
  const returnFocus = useReturnFocus()

  const { apply, toggleAgent } = useSkillLinkOps()

  /** 停用一批（整组、对某个智能体全关）先确认；启用直接做 */
  const dispatch = useCallback(
    (group: SkillGroupKey, ops: LinkOp[], confirmDisable: boolean) => {
      if (ops.length === 0) return
      if (confirmDisable && !ops[0].enable) {
        setConfirm({ kind: "disable", group, ops })
        return
      }
      void apply(packs[group], ops)
    },
    [apply, packs]
  )

  // ── 详情抽屉 ──
  const [detail, setDetail] = useState<{
    group: SkillGroupKey
    skill: PackSkill
  } | null>(null)
  const [detailContent, setDetailContent] = useState("")
  const [detailLoading, setDetailLoading] = useState(false)
  const beginDetail = useLatestCall()
  const openDetail = useCallback(
    (group: SkillGroupKey, skill: PackSkill) => {
      const current = beginDetail()
      setDetail({ group, skill })
      setDetailContent("")
      setDetailLoading(true)
      packs[group]
        .content(skill.id)
        .then((body) => {
          if (current()) setDetailContent(parseYamlFrontMatter(body).body)
        })
        .catch((err: unknown) => {
          if (current())
            notify({
              tone: "error",
              title: t("loadFailed"),
              description: toErrorMessage(err),
            })
        })
        .finally(() => {
          if (current()) setDetailLoading(false)
        })
    },
    [beginDetail, packs, t, notify]
  )

  // ── 画 ──
  const query = search.trim().toLowerCase()
  const matches = useCallback(
    (skill: PackSkill) =>
      !query ||
      skill.id.toLowerCase().includes(query) ||
      skill.name.toLowerCase().includes(query) ||
      skill.description.toLowerCase().includes(query),
    [query]
  )

  const groupLabel = (group: SkillGroupKey) => t(`groups.${group}`)
  const agentNames = joinNames(
    inUse.map((a) => getAgentLabel(a.agent_type)),
    locale
  )

  const renderSkillRow = (group: SkillGroupKey, skill: PackSkill) => {
    // 点标记去「我自己的」里看：改过的是那份备份，名字被占的是占着的那一个
    const mine = skill.modified
      ? latestBackupId(library, skill.id)
      : skill.nameTaken && library.some((s) => s.id === skill.id)
        ? skill.id
        : null
    return (
      <LinkedSkillRow
        key={skill.id}
        skill={skill}
        pack={packs[group]}
        agents={agents}
        badge={
          skill.badge && (
            <SkillBadge
              {...skill.badge}
              title={
                mine === null
                  ? undefined
                  : skill.nameTaken
                    ? t("openNameTaken", { skill: skill.id })
                    : t("openBackup", { skill: skill.name })
              }
              onClick={mine && onOpenMine ? () => onOpenMine(mine) : undefined}
            />
          )
        }
        onOpen={() => openDetail(group, skill)}
        onToggle={(ops) => dispatch(group, ops, false)}
        onToggleAgent={(skillId, agentType) =>
          void toggleAgent(packs[group], skillId, agentType)
        }
        expanded={expanded.has(skill.id)}
        onToggleExpanded={() => setExpanded((prev) => toggleIn(prev, skill.id))}
      />
    )
  }

  const renderGroup = (group: SkillGroupKey, extra?: ReactNode) => {
    const pack = packs[group]
    const visible = pack.skills.filter(matches)
    if (query && visible.length === 0 && !pack.error) return null
    const isOpen = query ? true : openGroups.has(group)
    const ids = pack.skills.map((s) => s.id)
    const readyIds = new Set(
      pack.skills.filter((s) => s.ready).map((s) => s.id)
    )
    const isReady = (id: string) => readyIds.has(id)
    const modes = pack.skills.map(
      (s) => skillSwitchState(s.id, inUseTypes, pack.statuses).mode
    )
    // 标题上的数字只数全开的；半开的让整组的开关显示成半开
    const onCount = modes.filter((mode) => mode === "on").length
    const groupMode: SwitchMode =
      modes.length > 0 && onCount === modes.length
        ? "on"
        : modes.some((mode) => mode !== "off")
          ? "partial"
          : "off"
    const groupOps = skillToggleOps(ids, inUseTypes, pack.statuses, isReady)
    const name = groupLabel(group)
    const setAll = (targets: DeltaTarget[], enable: boolean) =>
      afterMenu.run(() =>
        dispatch(
          group,
          computeLinkDelta(targets, enable, pack.statuses, isReady),
          true
        )
      )
    return (
      <section
        key={group}
        data-skill-group={group}
        className="rounded-lg border bg-card"
      >
        <div className="flex items-center gap-2 px-3 py-2">
          {/* 放不下时左边换行，右边的开关和「更多」不能被挤出屏幕 */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <button
              type="button"
              aria-expanded={isOpen}
              className="flex min-w-0 items-center gap-1.5 text-sm font-semibold"
              onClick={() => setOpenGroups((prev) => toggleIn(prev, group))}
            >
              {isOpen ? (
                <ChevronDown className="h-4 w-4 shrink-0" />
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 rtl:-scale-x-100" />
              )}
              <span className="truncate">{name}</span>
            </button>
            {!pack.loading && !pack.error && (
              <span
                data-group-count
                className="shrink-0 text-xs tabular-nums text-muted-foreground"
              >
                {onCount} / {ids.length}
              </span>
            )}
            {extra}
          </div>
          <span className={SWITCH_COL}>
            <SkillSwitch
              mode={groupMode}
              aria-label={t("groupSwitch", { group: name, agents: agentNames })}
              disabled={pack.loading || groupOps.length === 0}
              onCheckedChange={() => dispatch(group, groupOps, true)}
            />
          </span>
          <span className={TAIL_COL}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("moreFor", { name })}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                onCloseAutoFocus={afterMenu.onCloseAutoFocus}
              >
                {inUse.map((agent) => {
                  const label = getAgentLabel(agent.agent_type)
                  const targets = ids.map((skillId) => ({
                    skillId,
                    agentType: agent.agent_type,
                  }))
                  return (
                    <div key={agent.agent_type}>
                      <DropdownMenuLabel className="flex items-center gap-1.5">
                        <AgentMark
                          agentType={agent.agent_type}
                          className="h-3.5 w-3.5"
                        />
                        {label}
                      </DropdownMenuLabel>
                      <DropdownMenuItem
                        data-testid={`enable-all-${group}-${agent.agent_type}`}
                        onSelect={() => setAll(targets, true)}
                      >
                        {t("enableAll")}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        data-testid={`disable-all-${group}-${agent.agent_type}`}
                        onSelect={() => setAll(targets, false)}
                      >
                        {t("disableAll")}
                      </DropdownMenuItem>
                    </div>
                  )
                })}
                {group === "office" && (
                  <>
                    {inUse.length > 0 && <DropdownMenuSeparator />}
                    {officecli.info?.installed && (
                      <>
                        <DropdownMenuItem
                          disabled={officecli.syncing}
                          onSelect={() => void officecli.sync()}
                        >
                          {tOffice("detection.syncSkills")}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-destructive focus:text-destructive"
                          onSelect={() =>
                            afterMenu.run(() =>
                              setConfirm({ kind: "uninstall" })
                            )
                          }
                        >
                          {tOffice("detection.uninstall")}
                        </DropdownMenuItem>
                      </>
                    )}
                    <DropdownMenuCheckboxItem
                      checked={officecli.autoPreview}
                      onCheckedChange={(next) =>
                        officecli.toggleAutoPreview(next === true)
                      }
                    >
                      {tOffice("autoPreviewLabel")}
                    </DropdownMenuCheckboxItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
        {group === "office" && officecli.info?.runtimeError && (
          <p className="whitespace-pre-wrap break-words border-t px-3 py-2 text-2xs text-amber-600 dark:text-amber-400">
            {officecli.info.runtimeError}
          </p>
        )}
        {group === "office" && officecli.stream.status !== "idle" && (
          <div
            role="log"
            aria-live="polite"
            className="max-h-[12.5rem] overflow-y-auto border-t bg-muted/50 p-3 font-mono text-2xs leading-relaxed text-muted-foreground"
          >
            {officecli.stream.logs.map((line, i) => (
              <div
                key={i}
                className={line.startsWith("ERROR:") ? "text-destructive" : ""}
              >
                {line}
              </div>
            ))}
          </div>
        )}
        {isOpen &&
          (pack.loading && pack.skills.length === 0 ? (
            <div className="flex items-center gap-2 border-t px-3 py-3 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("loading")}
            </div>
          ) : pack.error != null ? (
            // 哪一组没读出来，只那一组显示失败和重试
            <div className="border-t">
              <SettingsLoadError
                message={pack.error}
                onRetry={() => void pack.reload()}
              />
            </div>
          ) : (
            visible.map((skill) => renderSkillRow(group, skill))
          ))}
      </section>
    )
  }

  const officeExtra = officecli.detecting ? (
    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
  ) : officecli.info?.installed ? (
    <>
      {officecli.info.version && (
        <span className="shrink-0 text-xs text-muted-foreground">
          {officecliLabel(officecli.info.version)}
        </span>
      )}
      {officecli.info.runtimeError && (
        <Badge
          variant="outline"
          className="h-5 shrink-0 border-amber-500/40 bg-amber-500/10 px-1.5 text-3xs text-amber-600 dark:text-amber-400"
        >
          {tOffice("detection.notRunnable")}
        </Badge>
      )}
      {officecli.syncing && (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
      )}
    </>
  ) : (
    <Button
      size="sm"
      variant="outline"
      disabled={officecli.installing}
      onClick={() => void officecli.install()}
    >
      {officecli.installing ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : (
        <Download className="h-3.5 w-3.5" />
      )}
      {t("installOfficecli")}
    </Button>
  )

  const groups = [
    renderGroup("coding"),
    renderGroup("science"),
    renderGroup("office", officeExtra),
    renderGroup("ui"),
  ]
  const nothingMatches = query !== "" && groups.every((g) => g === null)

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      {claudeNote && (
        <SettingNote
          icon={AlertTriangle}
          className="mb-3 shrink-0 border-amber-500/40 bg-amber-500/5"
        >
          <span data-testid="claude-skills-note">{claudeNote}</span>
        </SettingNote>
      )}
      {agents.error != null ? (
        <div className="rounded-lg border bg-card">
          <SettingsLoadError
            message={agents.error}
            onRetry={() => void loadAgents()}
          />
        </div>
      ) : (
        <>
          {/* 列头：这一列开关作用的智能体（在用的那几个） */}
          <div className="flex shrink-0 items-center gap-2 px-3 pb-2">
            <span className="flex-1" />
            <AgentIcons testId="skill-agent-header" agentTypes={inUseTypes} />
            <span className={TAIL_COL} />
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
            {groups}
            {nothingMatches && (
              <div className="py-8 text-center text-sm text-muted-foreground">
                {t("emptySearch")}
              </div>
            )}
          </div>
        </>
      )}

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open) setConfirm(null)
        }}
      >
        <AlertDialogContent {...returnFocus} {...confirmPlace}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.kind === "uninstall"
                ? t("confirmUninstall")
                : t("confirmDisable.title", {
                    count:
                      confirm?.kind === "disable"
                        ? new Set(confirm.ops.map((op) => op.expertId)).size
                        : 0,
                  })}
            </AlertDialogTitle>
            {confirm?.kind === "disable" && (
              <AlertDialogDescription>
                {t("confirmDisable.body")}
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pendingConfirm = confirm
                setConfirm(null)
                if (pendingConfirm?.kind === "disable") {
                  void apply(packs[pendingConfirm.group], pendingConfirm.ops)
                } else if (pendingConfirm?.kind === "uninstall") {
                  void officecli.uninstall()
                }
              }}
            >
              {confirm?.kind === "uninstall"
                ? tOffice("detection.uninstall")
                : t("disable")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Drawer
        open={detail !== null}
        onOpenChange={(open) => {
          if (!open) setDetail(null)
        }}
        swipeDirection="right"
      >
        <DrawerContent className="flex w-[min(42.5rem,calc(100vw-1rem))] flex-col sm:max-w-[42.5rem]">
          {detail && (
            <>
              <DrawerHeader className="pr-12">
                <DrawerTitle className="flex items-center gap-2">
                  <detail.skill.icon className="h-5 w-5 text-primary/80" />
                  {detail.skill.name}
                </DrawerTitle>
                <DrawerDescription>
                  {detail.skill.description}
                </DrawerDescription>
                {detail.skill.ready && onOpenMine && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-1 w-fit"
                    onClick={() =>
                      setCopying({
                        name: detail.skill.name,
                        source: { id: detail.skill.id },
                        suggestedId: copyIdFor(
                          detail.skill.id,
                          new Set(library.map((item) => item.id))
                        ),
                      })
                    }
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {t("copyToEdit")}
                  </Button>
                )}
              </DrawerHeader>
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pb-4">
                {detail.group === "ui" && (
                  <p className="text-xs leading-5 text-muted-foreground">
                    {tUi("usage")}
                  </p>
                )}
                {detailLoading ? (
                  <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {t("loadingContent")}
                  </div>
                ) : (
                  <SkillMarkdown>{detailContent}</SkillMarkdown>
                )}
              </div>
            </>
          )}
        </DrawerContent>
      </Drawer>

      <CopySkillDialog
        request={copying}
        onClose={() => setCopying(null)}
        onCopied={(id, stillOpen) => {
          // 没等复制好就关掉的：不跳过去，下次起名字要让开它
          if (!stillOpen) {
            void loadLibrary()
            return
          }
          setCopying(null)
          setDetail(null)
          onOpenMine?.(id, "edit")
        }}
      />
    </div>
  )
}
