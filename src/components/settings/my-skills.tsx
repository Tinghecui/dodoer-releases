"use client"

// 设置 → 技能 →「我自己的」：自己做的、智能体目录里的、文件夹里的、智能体自带的，
// 合成一个列表（lib/my-skills.ts）。中央目录里的和「内置技能」同一种行、同一种
// 开关；别处的没有开关，写着在哪个智能体里。点名字在右边（窄的时候从底下）打开。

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
  Loader2,
  MoreHorizontal,
  Sparkles,
  X,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { AskDialog, type Ask } from "@/components/settings/ask-dialog"
import {
  CopySkillDialog,
  type CopySkillRequest,
} from "@/components/settings/copy-skill-dialog"
import { ImportAgentSkillsDialog } from "@/components/settings/import-agent-skills-dialog"
import { MySkillDetail } from "@/components/settings/my-skill-detail"
import {
  NewSkillDialog,
  type CreatedSkill,
} from "@/components/settings/new-skill-dialog"
import { SettingsLoadError } from "@/components/settings/settings-load-error"
import { useSkillNotice } from "@/components/settings/skill-notice"
import {
  AgentIcons,
  AgentMark,
  LinkedSkillRow,
  SkillAgentRows,
  SkillRow,
  TAIL_COL,
} from "@/components/settings/skill-rows"
import { DirectoryBrowserDialog } from "@/components/shared/directory-browser-dialog"
import { SettingNote } from "@/components/shared/setting-card"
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
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useMobileBackOverride } from "@/components/layout/mobile-back-button"
import { useAfterMenu } from "@/hooks/use-after-menu"
import { useAskPlace, useAskTurn } from "@/hooks/use-ask-turn"
import { invalidateAgentSkillsCache } from "@/hooks/use-agent-skills"
import { useMySkills } from "@/hooks/use-my-skills"
import { useLatestCall } from "@/hooks/use-latest-call"
import { useReturnFocus } from "@/hooks/use-return-focus"
import {
  pendingSave,
  useSkillEditor,
  type SaveAgreed,
} from "@/hooks/use-skill-editor"
import {
  useSkillFailureLines,
  useSkillFailureText,
} from "@/hooks/use-skill-failure-text"
import { useSkillLinkOps } from "@/hooks/use-skill-link-ops"
import { customDeleteSkills, customImportSkill, openFolder } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { getAgentLabel } from "@/lib/custom-agents"
import { leaveInPage } from "@/lib/in-page-navigation"
import { joinNames } from "@/lib/join-names"
import {
  copyIdFor,
  filterMySkills,
  isLibrarySkill,
  mySkillDir,
  mySkillEntries,
  mySkillFolders,
  type MySkill,
  type MySkillSource,
} from "@/lib/my-skills"
import { deleteOwnSkill } from "@/lib/own-skills"
import { isLocalDesktop } from "@/lib/platform"
import { restoreFocus } from "@/lib/restore-focus"
import { parseSkillFailure } from "@/lib/skill-link-errors"
import { computeLinkDelta, isLinkEnabled, statusKey } from "@/lib/skill-links"
import type { AgentType, CustomImportResult, LinkOp } from "@/lib/types"

/** 列表和详情各自最少要多宽，放不下就改成从底下打开 */
const LIST_MIN = 300
const DETAIL_MIN = 420

/** 页面右上角的按钮调这些 */
export interface MySkillsActions {
  refresh: () => void
  create: () => void
  importFromDisk: () => void
  importFromAgent: () => void
  select: () => void
}

export interface OpenMySkill {
  id: string
  mode: "view" | "edit"
}

export interface MySkillsProps {
  search: string
  /** 进来就打开的那一个（中央目录里的 id） */
  openSkill?: OpenMySkill | null
  onRegisterActions?: (actions: MySkillsActions) => void
}

interface RowAction {
  key: string
  label: string
  run: () => void
  destructive?: boolean
}

type ConfirmState =
  | { kind: "disable"; ops: LinkOp[] }
  | { kind: "delete"; skills: MySkill[] }
  | null

/** 正在分享的，按技能。整页共用：切走标签再回来，等着的那次还在 */
const sharing = new Set<string>()
/**
 * 现在挂着的那个列表怎么重读。保存、导入、分享是切走以前点的话，做完的时候点它的
 * 那个列表已经不在了，要重读的是回来以后新挂上的这一个。
 */
let reloadShown: (() => Promise<void>) | null = null

export function MySkills({
  search,
  openSkill = null,
  onRegisterActions,
}: MySkillsProps) {
  const t = useTranslations("SkillsPage")
  const locale = useLocale()
  const { notify, clear: clearNotice, dismiss } = useSkillNotice()
  const failureText = useSkillFailureText()
  const failureLines = useSkillFailureLines()
  const { apply, toggleAgent } = useSkillLinkOps()
  const data = useMySkills()
  const { skills, agents, pack, folders, builtinIds, libraryIds, reload } = data
  const { inUse, inUseTypes, claudeNote } = agents
  const everyAgent = useMemo(
    () => [...agents.inUse, ...agents.others],
    [agents.inUse, agents.others]
  )

  // ── 打开的那一个 ──
  const editor = useSkillEditor()
  const { open: openEditor, close: closeEditor, closeDeleted, leave } = editor
  const openKey = editor.skill?.key ?? null
  // 磁盘上没有了：有没保存的改动时还留着，不能让写的东西一起没了
  const opened =
    skills.find((s) => s.key === openKey) ??
    (editor.dirty ? editor.skill : null)
  // 每打开一次换一个数：详情按它重新挂上，焦点跟过去
  const [opening, setOpening] = useState(0)
  const show = useCallback(
    (skill: MySkill, mode: "view" | "edit") => {
      openEditor(skill, mode)
      setOpening((n) => n + 1)
    },
    [openEditor]
  )
  // 刚建好、刚复制、刚导进来的，和别处要求打开的：等列表里有了再打开
  const [pendingOpen, setPendingOpen] = useState<{
    key: string
    mode: "view" | "edit"
  } | null>(() =>
    openSkill ? { key: `library:${openSkill.id}`, mode: openSkill.mode } : null
  )
  // 等的这会儿人自己开了或关了一个，就不再跳过去
  const beginJump = useLatestCall()
  const stay = useCallback(() => {
    beginJump()
    setPendingOpen(null)
  }, [beginJump])
  const open = useCallback(
    (skill: MySkill, mode: "view" | "edit" = "view") => {
      stay()
      if (skill.key === openKey) {
        if (mode === "edit") editor.setEditing(true)
        setOpening((n) => n + 1)
        return
      }
      leave(() => show(skill, mode))
    },
    [stay, openKey, editor, leave, show]
  )
  const rootRef = useRef<HTMLDivElement | null>(null)
  /** 焦点丢了就放到第一个还在的那一行的名字上；都没有就是整个列表 */
  const focusRow = useCallback((keys: readonly (string | null)[]) => {
    restoreFocus(() => {
      const root = rootRef.current
      for (const key of keys) {
        const name =
          key &&
          root?.querySelector<HTMLElement>(
            `[data-my-skill="${CSS.escape(key)}"] [data-skill-name]`
          )
        if (name) return name
      }
      return root
    })
  }, [])
  const close = useCallback(() => {
    stay()
    leave(() => {
      closeEditor()
      focusRow([openKey])
    })
  }, [stay, leave, closeEditor, focusRow, openKey])
  const { leaveWanted } = editor
  useEffect(() => {
    // 人自己要去别处（正问着的，和排在别的问句后面的）：等有了结果再跳，不把他要去
    // 的地方顶掉。正问着别的，`leave` 会排在后面
    if (!pendingOpen || leaveWanted) return
    const skill = skills.find((s) => s.key === pendingOpen.key)
    if (!skill) return
    const frame = requestAnimationFrame(() => {
      setPendingOpen(null)
      leave(() => show(skill, pendingOpen.mode))
      rootRef.current
        ?.querySelector<HTMLElement>(
          `[data-my-skill="${CSS.escape(skill.key)}"]`
        )
        ?.scrollIntoView?.({ block: "nearest" })
    })
    return () => cancelAnimationFrame(frame)
  }, [pendingOpen, leaveWanted, skills, leave, show])

  // 手机上标题栏的返回：先问要不要丢掉改动
  useMobileBackOverride(editor.dirty ? () => leave(leaveInPage) : null)

  // ── 筛选 ──
  const [source, setSource] = useState<MySkillSource>("all")
  const folderOptions = useMemo(() => mySkillFolders(skills), [skills])
  // 选着的那个文件夹里的技能都删光了：退回全部
  const activeSource: MySkillSource =
    source.startsWith("folder:") &&
    !folderOptions.some((f) => `folder:${f.path}` === source)
      ? "all"
      : source
  const visible = useMemo(
    () =>
      filterMySkills(skills, {
        source: activeSource,
        query: search,
        isEnabledFor: (id, agentType) =>
          isLinkEnabled(pack.statuses.get(statusKey(id, agentType))),
      }),
    [skills, activeSource, search, pack.statuses]
  )
  const sourceText = (skill: MySkill): string => {
    switch (skill.kind) {
      case "backup":
        return t("mine.sources.builtin")
      case "folder":
        return skill.folder?.name ?? ""
      case "bundled":
        return t("mine.sources.bundled", {
          agent: joinNames(skill.agentTypes.map(getAgentLabel), locale),
        })
      default:
        return t("mine.sources.global")
    }
  }

  // ── 多选 ──
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const pickable = visible.filter(isLibrarySkill)
  const chosen = pickable.filter((s) => picked.has(s.id))
  const stopSelecting = () => {
    setSelecting(false)
    setPicked(new Set())
  }

  // ── 新建、导入、复制 ──
  const [creating, setCreating] = useState(false)
  const [importingAgent, setImportingAgent] = useState(false)
  const [importingDisk, setImportingDisk] = useState(false)
  const [copying, setCopying] = useState<CopySkillRequest | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState>(null)
  const confirmOpen = useAskTurn(confirm !== null) && confirm !== null
  // 和一句话的弹窗一样：紧跟着上一句的换个高度，刚出来时连点的不算
  const { place: confirmPlace } = useAskPlace(confirmOpen)
  const [deleting, setDeleting] = useState(false)
  const afterMenu = useAfterMenu()
  const returnFocus = useReturnFocus()

  const refreshAfterChange = useCallback(
    async (agentTypes: Iterable<AgentType> = []) => {
      for (const agentType of agentTypes) invalidateAgentSkillsCache(agentType)
      await (reloadShown ?? reload)()
    },
    [reload]
  )
  useEffect(() => {
    reloadShown = reload
    return () => {
      if (reloadShown === reload) reloadShown = null
    }
  }, [reload])

  const fail = useCallback(
    (title: string, err: unknown, name?: string) => {
      const reason = toErrorMessage(err)
      const text = failureText(reason)
      notify({
        tone: "error",
        title,
        description: name
          ? t("failures.at", { reason: text, path: name })
          : text,
      })
      // 列表是旧的：重读一次
      if (parseSkillFailure(reason).kind === "gone") void refreshAfterChange()
    },
    [notify, failureText, refreshAfterChange, t]
  )

  const handleCreated = async (created: CreatedSkill, stillOpen: boolean) => {
    // 没等建好就把对话框关掉了：只让它出现在列表里
    if (stillOpen) {
      setCreating(false)
      clearNotice()
      beginJump()
      setPendingOpen({ key: created.key, mode: "edit" })
      if (created.enableFor.length > 0) {
        await apply(
          pack,
          created.enableFor.map((agentType) => ({
            expertId: created.id,
            agentType,
            enable: true,
          }))
        )
      }
    }
    await refreshAfterChange(everyAgent.map((a) => a.agent_type))
  }

  const importPath = useCallback(
    async (path: string) => {
      setImportingDisk(false)
      clearNotice()
      const current = beginJump()
      try {
        const item = await customImportSkill({ sourcePath: path })
        if (current()) {
          setPendingOpen({ key: `library:${item.id}`, mode: "view" })
        }
        await refreshAfterChange()
      } catch (err) {
        fail(t("mine.importFailed"), err)
      }
    },
    [clearNotice, beginJump, refreshAfterChange, fail, t]
  )

  // 本机桌面版用系统的选择框；网页版、远程的要选服务器上的目录
  const importFromDisk = useCallback(async () => {
    if (!isLocalDesktop()) {
      setImportingDisk(true)
      return
    }
    try {
      const { open: pick } = await import("@tauri-apps/plugin-dialog")
      const path = await pick({
        directory: true,
        multiple: false,
        title: t("mine.importDiskTitle"),
      })
      if (typeof path === "string") await importPath(path)
    } catch (err) {
      fail(t("mine.importFailed"), err)
    }
  }, [importPath, fail, t])

  const handleImported = (results: CustomImportResult[]) => {
    const ok = results.filter((r) => r.ok).length
    const failed = results.filter((r) => !r.ok && !r.skipped)
    if (failed.length > 0) {
      notify({
        tone: "error",
        title: t("mine.importedPartial", { ok, failed: failed.length }),
        description: failureLines(failed.map((r) => r.error)),
      })
    } else {
      notify({ tone: "success", title: t("mine.imported", { count: ok }) })
    }
    void refreshAfterChange()
  }

  const copyOf = useCallback(
    (skill: MySkill): CopySkillRequest => ({
      name: skill.name,
      source: isLibrarySkill(skill) ? { id: skill.id } : { path: skill.path },
      suggestedId: copyIdFor(skill.backupOf ?? skill.id, libraryIds),
      ready: () => pendingSave(skill.key),
    }),
    [libraryIds]
  )

  /** 只在一个智能体或文件夹里的：放一份到中央目录，再给在用的其他智能体 */
  const share = useCallback(
    async (skill: MySkill) => {
      // 正在存的话等它存完，不然拿出去的是旧的；没存成就不拿了
      const saving = pendingSave(skill.key)
      const own = `share:${skill.key}`
      clearNotice()
      if (!saving) dismiss(own)
      else {
        notify({
          tone: "busy",
          own,
          title: t("mine.shareAfterSave"),
          description: skill.name,
        })
      }
      if (sharing.has(skill.key)) return
      sharing.add(skill.key)
      try {
        if (saving) {
          if (!(await saving)) {
            notify({
              tone: "error",
              own,
              title: t("mine.shareNotSaved"),
              description: skill.name,
            })
            return
          }
          dismiss(own)
        }
        const item = await customImportSkill({
          sourcePath: skill.path,
          id: skill.id,
        })
        // 本来就有的那个智能体不动：它自己的文件夹占着位置
        await apply(
          pack,
          inUseTypes
            .filter((a) => skill.folder || !skill.agentTypes.includes(a))
            .map((agentType) => ({
              expertId: item.id,
              agentType,
              enable: true,
            })),
          { keepNotice: true }
        )
        await refreshAfterChange()
      } catch (err) {
        fail(t("applyFailed"), err, skill.name)
      } finally {
        sharing.delete(skill.key)
      }
    },
    [
      clearNotice,
      dismiss,
      notify,
      apply,
      pack,
      inUseTypes,
      refreshAfterChange,
      fail,
      t,
    ]
  )

  const remove = async (targets: MySkill[]) => {
    setDeleting(true)
    clearNotice()
    const failures: string[] = []
    const failedKeys = new Set<string>()
    const library = targets.filter(isLibrarySkill)
    try {
      if (library.length > 0) {
        for (const r of await customDeleteSkills(library.map((s) => s.id))) {
          if (r.ok) continue
          failures.push(r.error ?? "")
          failedKeys.add(`library:${r.id}`)
        }
      }
      for (const skill of targets.filter((s) => !isLibrarySkill(s))) {
        const entries = mySkillEntries(skill)
        const errors: string[] = []
        for (const place of entries) {
          await deleteOwnSkill(place).catch((err: unknown) =>
            errors.push(toErrorMessage(err))
          )
        }
        // 有几处早就不在了、剩下的都删掉了：这个技能就是没了
        const done =
          errors.length < entries.length &&
          errors.every((e) => parseSkillFailure(e).kind === "gone")
        if (done) continue
        failures.push(...errors)
        failedKeys.add(skill.key)
      }
    } catch (err) {
      failures.push(toErrorMessage(err))
      for (const skill of targets) failedKeys.add(skill.key)
    }
    setDeleting(false)
    setConfirm(null)
    if (failures.length > 0) {
      notify({
        tone: "error",
        title: t("mine.deleteFailed", { count: failedKeys.size }),
        description: failureLines(failures),
      })
    }
    // 按此刻开着的认：删的这会儿可能已经换成别的了
    closeDeleted(
      new Set(targets.map((s) => s.key).filter((key) => !failedKeys.has(key)))
    )
    setPicked(new Set())
    // 删掉的那一行连同它的按钮都没了：焦点到它原来位置上的那一行
    const at = visible.findIndex((s) => s.key === targets[0]?.key)
    const nearby = [
      ...visible.slice(Math.max(at, 0)),
      ...visible.slice(0, Math.max(at, 0)).reverse(),
    ].map((s) => s.key)
    await refreshAfterChange(everyAgent.map((a) => a.agent_type))
    focusRow(nearby)
  }

  const save = async (skill: MySkill, agreed?: SaveAgreed) => {
    const result = await editor.save(skill, agreed)
    if (result === "saved" || result === "gone") {
      await refreshAfterChange(everyAgent.map((a) => a.agent_type))
    }
  }

  const actionsOf = useCallback(
    (skill: MySkill): RowAction[] => {
      const actions: RowAction[] = []
      if (skill.kind !== "bundled") {
        actions.push({
          key: "edit",
          label: t("mine.edit"),
          run: () => open(skill, "edit"),
        })
      }
      if (!isLibrarySkill(skill) && !libraryIds.has(skill.id)) {
        actions.push({
          key: "share",
          label: t("mine.share"),
          run: () => void share(skill),
        })
      }
      actions.push(
        {
          key: "copy",
          label: skill.kind === "bundled" ? t("copyToEdit") : t("mine.copy"),
          run: () => setCopying(copyOf(skill)),
        },
        {
          key: "open-folder",
          label: t("mine.openInWindow"),
          run: () => {
            openFolder(mySkillDir(skill)).catch((err: unknown) =>
              fail(t("openFolderFailed"), err)
            )
          },
        }
      )
      if (skill.kind !== "bundled") {
        actions.push({
          key: "delete",
          label: t("mine.delete"),
          destructive: true,
          run: () => setConfirm({ kind: "delete", skills: [skill] }),
        })
      }
      return actions
    },
    [t, open, share, copyOf, fail, libraryIds]
  )

  // ── 右上角的按钮 ──
  useEffect(() => {
    onRegisterActions?.({
      refresh: () => void reload(),
      create: () => setCreating(true),
      importFromDisk: () => void importFromDisk(),
      importFromAgent: () => setImportingAgent(true),
      select: () => setSelecting(true),
    })
  }, [onRegisterActions, reload, importFromDisk])

  // ── 宽窄 ──
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const measure = () => setWidth(root.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  const narrow = width > 0 && width < LIST_MIN + DETAIL_MIN
  const percent = (px: number) =>
    Math.min(95, Math.max(5, (px / (width || 1200)) * 100))

  // ── 画 ──
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const toggleIn = (set: ReadonlySet<string>, value: string) => {
    const next = new Set(set)
    if (!next.delete(value)) next.add(value)
    return next
  }

  const menuOf = (skill: MySkill): ReactNode => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("moreFor", { name: skill.name })}
        >
          <MoreHorizontal className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={afterMenu.onCloseAutoFocus}
      >
        {actionsOf(skill).map((action) => (
          <DropdownMenuItem
            key={action.key}
            className={
              action.destructive
                ? "text-destructive focus:text-destructive"
                : undefined
            }
            onSelect={() => afterMenu.run(action.run)}
          >
            {action.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const renderRow = (skill: MySkill) => {
    const library = isLibrarySkill(skill)
    const packSkill = library
      ? pack.skills.find((s) => s.id === skill.id)
      : undefined
    const shared = {
      onOpen: () => open(skill),
      selected: skill.key === openKey,
      leading: selecting ? (
        <Checkbox
          aria-label={t("mine.selectOne", { name: skill.name })}
          disabled={!library}
          checked={library && picked.has(skill.id)}
          onCheckedChange={() => setPicked((prev) => toggleIn(prev, skill.id))}
        />
      ) : undefined,
      badge: skill.showId ? (
        <span
          dir="ltr"
          className="min-w-0 truncate font-mono text-2xs text-muted-foreground"
        >
          {skill.id}
        </span>
      ) : undefined,
      aside: (
        <span className="max-w-28 shrink-0 truncate text-xs text-muted-foreground">
          {sourceText(skill)}
        </span>
      ),
    }
    return (
      <ContextMenu key={skill.key}>
        <ContextMenuTrigger asChild>
          <div
            data-my-skill={skill.key}
            data-kind={skill.kind}
            className="border-t first:border-t-0"
          >
            {packSkill ? (
              <LinkedSkillRow
                {...shared}
                skill={{ ...packSkill, name: skill.name }}
                pack={pack}
                agents={agents}
                onToggle={(ops) => void apply(pack, ops)}
                onToggleAgent={(id, agentType) =>
                  void toggleAgent(pack, id, agentType)
                }
                expanded={expanded.has(skill.id)}
                onToggleExpanded={() =>
                  setExpanded((prev) => toggleIn(prev, skill.id))
                }
                menu={menuOf(skill)}
              />
            ) : (
              <SkillRow
                {...shared}
                id={skill.id}
                icon={Sparkles}
                name={skill.name}
                control={
                  <>
                    <AgentIcons agentTypes={skill.agentTypes} max={3} />
                    <span className={TAIL_COL}>{menuOf(skill)}</span>
                    <span className={TAIL_COL} />
                  </>
                }
              />
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={afterMenu.onCloseAutoFocus}>
          {actionsOf(skill).map((action) => (
            <ContextMenuItem
              key={action.key}
              className={
                action.destructive
                  ? "text-destructive focus:text-destructive"
                  : undefined
              }
              onSelect={() => afterMenu.run(action.run)}
            >
              {action.label}
            </ContextMenuItem>
          ))}
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  const chosenOps = (enable: boolean, types: readonly AgentType[]) =>
    computeLinkDelta(
      chosen.flatMap((skill) =>
        types.map((agentType) => ({ skillId: skill.id, agentType }))
      ),
      enable,
      pack.statuses,
      () => true
    )
  const dispatch = (ops: LinkOp[]) => {
    if (ops.length === 0) return
    if (ops[0].enable) void apply(pack, ops)
    else setConfirm({ kind: "disable", ops })
  }

  const bulkBar = (
    <div
      role="toolbar"
      aria-label={t("mine.select")}
      className="flex shrink-0 flex-wrap items-center gap-2 px-3 pb-2"
    >
      <Checkbox
        aria-label={t("mine.selectAll", { count: pickable.length })}
        disabled={pickable.length === 0}
        checked={
          chosen.length === 0
            ? false
            : chosen.length === pickable.length || "indeterminate"
        }
        onCheckedChange={(checked) =>
          setPicked(new Set(checked === true ? pickable.map((s) => s.id) : []))
        }
      />
      <span className="text-xs tabular-nums text-muted-foreground">
        {t("mine.selected", { count: chosen.length })}
      </span>
      <span className="flex-1" />
      <Button
        size="sm"
        variant="outline"
        disabled={chosenOps(true, inUseTypes).length === 0}
        onClick={() => dispatch(chosenOps(true, inUseTypes))}
      >
        {t("enable")}
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={chosenOps(false, inUseTypes).length === 0}
        onClick={() => dispatch(chosenOps(false, inUseTypes))}
      >
        {t("disable")}
      </Button>
      <Button
        size="sm"
        variant="outline"
        className="text-destructive hover:text-destructive"
        disabled={chosen.length === 0}
        onClick={() => setConfirm({ kind: "delete", skills: chosen })}
      >
        {t("mine.delete")}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={chosen.length === 0}
            aria-label={t("mine.byAgent")}
            title={t("mine.byAgent")}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={afterMenu.onCloseAutoFocus}
        >
          {inUse.map(({ agent_type: agentType }) => (
            <div key={agentType}>
              <DropdownMenuLabel className="flex items-center gap-1.5">
                <AgentMark agentType={agentType} className="h-3.5 w-3.5" />
                {getAgentLabel(agentType)}
              </DropdownMenuLabel>
              <DropdownMenuItem
                data-testid={`enable-chosen-${agentType}`}
                onSelect={() =>
                  afterMenu.run(() => dispatch(chosenOps(true, [agentType])))
                }
              >
                {t("enable")}
              </DropdownMenuItem>
              <DropdownMenuItem
                data-testid={`disable-chosen-${agentType}`}
                onSelect={() =>
                  afterMenu.run(() => dispatch(chosenOps(false, [agentType])))
                }
              >
                {t("disable")}
              </DropdownMenuItem>
            </div>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t("mine.stopSelecting")}
        title={t("mine.stopSelecting")}
        onClick={stopSelecting}
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  )

  const header = (
    <div className="flex shrink-0 items-center gap-2 px-3 pb-2">
      <Select
        value={activeSource}
        onValueChange={(value) => setSource(value as MySkillSource)}
      >
        <SelectTrigger
          size="sm"
          className="-ms-3 max-w-56 border-transparent bg-transparent text-xs dark:bg-transparent"
          aria-label={t("mine.source")}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="start">
          <SelectItem value="all">{t("mine.sources.all")}</SelectItem>
          <SelectItem value="global">{t("mine.sources.global")}</SelectItem>
          {folderOptions.length > 0 && (
            <SelectGroup>
              <SelectLabel>{t("mine.sources.folders")}</SelectLabel>
              {folderOptions.map((folder) => (
                <SelectItem
                  key={folder.path}
                  value={`folder:${folder.path}`}
                  title={folder.path}
                >
                  {folder.name}
                </SelectItem>
              ))}
            </SelectGroup>
          )}
          {everyAgent.length > 0 && (
            <SelectGroup>
              <SelectLabel>{t("mine.sources.agents")}</SelectLabel>
              {everyAgent.map(({ agent_type: agentType }) => (
                <SelectItem key={agentType} value={`agent:${agentType}`}>
                  <span className="flex items-center gap-2">
                    <AgentMark agentType={agentType} className="h-3.5 w-3.5" />
                    {getAgentLabel(agentType)}
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          )}
        </SelectContent>
      </Select>
      <span className="flex-1" />
      <AgentIcons testId="skill-agent-header" agentTypes={inUseTypes} />
      <span className={TAIL_COL} />
      <span className={TAIL_COL} />
    </div>
  )

  const empty = skills.length === 0
  const list = (
    <div className="flex h-full min-h-0 flex-col">
      {selecting ? bulkBar : header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {data.loading && empty ? (
          <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("loading")}
          </div>
        ) : visible.length > 0 ? (
          <div className="rounded-lg border bg-card">
            {visible.map(renderRow)}
          </div>
        ) : empty && data.failure == null ? (
          <div className="py-8 text-center text-sm text-muted-foreground">
            {t("mine.empty")}
          </div>
        ) : !empty ? (
          <div className="py-8 text-center text-sm text-muted-foreground">
            {t("emptySearch")}
          </div>
        ) : null}
      </div>
    </div>
  )

  const openedPackSkill =
    opened && isLibrarySkill(opened)
      ? pack.skills.find((s) => s.id === opened.id)
      : undefined
  const detail = opened && (
    <MySkillDetail
      key={opening}
      skill={opened}
      editor={editor}
      source={sourceText(opened)}
      usage={
        openedPackSkill ? (
          <SkillAgentRows
            skill={{ ...openedPackSkill, name: opened.name }}
            pack={pack}
            agents={agents}
            onToggleAgent={(id, agentType) =>
              void toggleAgent(pack, id, agentType)
            }
            tail={0}
          />
        ) : (
          <ul className="space-y-1.5">
            {opened.agentTypes.map((agentType) => (
              <li key={agentType} className="flex items-center gap-2 text-sm">
                <AgentMark agentType={agentType} className="h-4 w-4" />
                {getAgentLabel(agentType)}
              </li>
            ))}
          </ul>
        )
      }
      menu={menuOf(opened)}
      onSave={() => void save(opened)}
      onReset={editor.askReset}
      onCopy={() => setCopying(copyOf(opened))}
      onClose={close}
    />
  )

  // 只有一句话的几种确认，共用一个弹窗
  const questionFor = (skill: MySkill): Ask | null => {
    const { asking } = editor
    if (asking === null) return null
    if (asking.kind === "reset") {
      return {
        title: t("mine.unsaved.title", { name: skill.name }),
        action: t("mine.reset"),
        run: () => editor.reset(skill),
      }
    }
    const { kind, agreed } = asking
    const unreadable = kind === "changed" && agreed.over === null
    return {
      title: t(`mine.saveAsk.${unreadable ? "changedUnreadable" : kind}`, {
        name: skill.name,
      }),
      action: t(kind === "empty" ? "mine.saveEmpty" : "mine.saveAnyway"),
      run: () => void save(skill, agreed),
    }
  }
  const ask: Ask | null =
    opened && editor.leaving
      ? {
          title: t("mine.unsaved.title", { name: opened.name }),
          action: t("mine.unsaved.discard"),
          run: editor.confirmLeave,
        }
      : opened && questionFor(opened)

  const deletingOne =
    confirm?.kind === "delete" && confirm.skills.length === 1
      ? confirm.skills[0]
      : null

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="flex h-full min-h-0 flex-col outline-none"
    >
      {claudeNote && (
        <SettingNote
          icon={AlertTriangle}
          className="mb-3 shrink-0 border-amber-500/40 bg-amber-500/5"
        >
          <span data-testid="claude-skills-note">{claudeNote}</span>
        </SettingNote>
      )}
      {agents.error != null || pack.error != null ? (
        <div className="rounded-lg border bg-card">
          <SettingsLoadError
            message={agents.error ?? pack.error ?? ""}
            onRetry={() => void reload()}
          />
        </div>
      ) : (
        <>
          {/* 有的没读出来：照常显示读出来的，上面说几个没成（#526） */}
          {data.failure && (
            <div
              role="alert"
              className="mb-3 flex shrink-0 items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs"
            >
              <AlertTriangle
                aria-hidden
                className="h-3.5 w-3.5 shrink-0 text-amber-500"
              />
              <span className="min-w-0 flex-1 break-words">
                {t("mine.partialLoadFailed", {
                  count: data.failure.agents,
                  reason: failureText(data.failure.message),
                })}
              </span>
              <Button size="sm" variant="outline" onClick={() => void reload()}>
                {t("mine.retry")}
              </Button>
            </div>
          )}
          <div className="min-h-0 flex-1">
            {detail && !narrow ? (
              <ResizablePanelGroup direction="horizontal">
                <ResizablePanel
                  id="my-skills-list"
                  order={1}
                  defaultSize={45}
                  minSize={percent(LIST_MIN)}
                >
                  <div className="h-full pe-2">{list}</div>
                </ResizablePanel>
                <ResizableHandle withHandle />
                <ResizablePanel
                  id="my-skills-detail"
                  order={2}
                  defaultSize={55}
                  minSize={percent(DETAIL_MIN)}
                >
                  {detail}
                </ResizablePanel>
              </ResizablePanelGroup>
            ) : (
              list
            )}
          </div>
        </>
      )}

      <Drawer
        open={narrow && detail != null}
        onOpenChange={(next) => {
          if (!next) close()
        }}
        swipeDirection="down"
      >
        <DrawerContent showCloseButton={false} className="h-[90dvh]">
          <DrawerTitle className="sr-only">{opened?.name}</DrawerTitle>
          {detail}
        </DrawerContent>
      </Drawer>

      <NewSkillDialog
        open={creating}
        agents={agents}
        folders={folders}
        onClose={() => setCreating(false)}
        onCreated={(created, stillOpen) =>
          void handleCreated(created, stillOpen)
        }
      />
      <CopySkillDialog
        request={copying}
        onClose={() => setCopying(null)}
        onCopied={(id, stillOpen) => {
          if (stillOpen) {
            setCopying(null)
            beginJump()
            setPendingOpen({ key: `library:${id}`, mode: "edit" })
          }
          void refreshAfterChange()
        }}
      />
      <ImportAgentSkillsDialog
        open={importingAgent}
        agents={everyAgent}
        builtinIds={builtinIds}
        libraryIds={libraryIds}
        ready={(agentType, ids) =>
          Promise.all(
            skills
              .filter((skill) =>
                skill.places.some(
                  (p) => p.agentType === agentType && ids.has(p.skillId)
                )
              )
              .map((skill) => pendingSave(skill.key))
          )
        }
        onClose={() => setImportingAgent(false)}
        onImported={handleImported}
      />
      <DirectoryBrowserDialog
        open={importingDisk}
        onOpenChange={setImportingDisk}
        onSelect={(path) => void importPath(path)}
        title={t("mine.importDiskTitle")}
      />

      <AlertDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (!next && !deleting) setConfirm(null)
        }}
      >
        <AlertDialogContent {...returnFocus} {...confirmPlace}>
          <AlertDialogHeader>
            {/* 名字很长又不断开的也折行：不折的话整个弹窗被撑宽，按钮出屏 */}
            <AlertDialogTitle className="wrap-anywhere">
              {confirm?.kind === "disable"
                ? t("confirmDisable.title", {
                    count: new Set(confirm.ops.map((op) => op.expertId)).size,
                  })
                : deletingOne
                  ? t("mine.confirmDelete.one", { name: deletingOne.name })
                  : t("mine.confirmDelete.many", {
                      count:
                        confirm?.kind === "delete" ? confirm.skills.length : 0,
                    })}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-1">
                <p>
                  {confirm?.kind === "disable"
                    ? t("confirmDisable.body")
                    : deletingOne && !isLibrarySkill(deletingOne)
                      ? t("mine.confirmDelete.ownBody")
                      : t("mine.confirmDelete.libraryBody")}
                </p>
                {deletingOne && !isLibrarySkill(deletingOne) && (
                  <ul dir="ltr" className="break-all font-mono text-2xs">
                    {mySkillEntries(deletingOne).map(({ path }) => (
                      <li key={path}>{path}</li>
                    ))}
                  </ul>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {t("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant={confirm?.kind === "delete" ? "destructive" : undefined}
              disabled={deleting}
              onClick={(event) => {
                if (confirm?.kind === "disable") {
                  void apply(pack, confirm.ops)
                } else if (confirm?.kind === "delete") {
                  // 删完再关
                  event.preventDefault()
                  void remove(confirm.skills)
                }
              }}
            >
              {deleting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {confirm?.kind === "disable" ? t("disable") : t("mine.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AskDialog ask={ask} onClose={editor.cancelAsk} />
    </div>
  )
}
