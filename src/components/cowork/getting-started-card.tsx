"use client"

import { useEffect, useState, type ReactNode } from "react"
import { FolderPlus, KeyRound } from "lucide-react"
import { Button } from "@/components/ui/button"
import { WorkspaceFolderDialog } from "@/components/layout/workspace-folder-dialog"
import { useIsMac } from "@/hooks/use-is-mac"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { primeAiAccountsCapability } from "@/lib/cowork/ai-accounts"
import { COWORK_BUILD } from "@/lib/cowork/brand"
import { useCoworkText } from "@/lib/cowork/i18n"
import { useCoworkInfo } from "@/lib/cowork/info"
import { openModelsAndAccounts } from "@/lib/cowork/sign-in"
import { formatShortcutLabel } from "@/lib/keyboard-shortcuts"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

/**
 * Cowork (AI QA #93): the first steps for a workspace with no project yet,
 * under the welcome page's title. A new employee lands on an empty workspace
 * where nothing says "make a project, then talk to an agent".
 *
 * Shown only while the workspace has no folder at all and goes away by itself
 * once the first one is open — no dismiss button (decided with the user).
 * Waits for the folder list to load, so it never flashes for someone who does
 * have projects.
 *
 * The folder dialog outlives the steps: creating the project fills the folder
 * list (and hides the steps) while the dialog is still on its second page, and
 * its "Done" is what lands the user in the new project.
 */
export function GettingStartedCard() {
  const folders = useAppWorkspaceStore((s) => s.folders)
  const hydrated = useAppWorkspaceStore((s) => s.foldersHydrated)
  const [folderDialogOpen, setFolderDialogOpen] = useState(false)
  if (!COWORK_BUILD) return null
  const showSteps = hydrated && folders.length === 0
  if (!showSteps && !folderDialogOpen) return null
  return (
    <>
      {showSteps && (
        <GettingStartedSteps onOpenProject={() => setFolderDialogOpen(true)} />
      )}
      <WorkspaceFolderDialog
        open={folderDialogOpen}
        onOpenChange={setFolderDialogOpen}
      />
    </>
  )
}

type Step = { title: string; hint: string; action?: ReactNode }

function GettingStartedSteps({ onOpenProject }: { onOpenProject: () => void }) {
  const t = useCoworkText()
  const info = useCoworkInfo()
  const projectsRoot = info?.projectsRoot ?? null
  const { shortcuts } = useShortcutSettings()
  const isMac = useIsMac()
  const portal = info?.portal === true

  // 按钮点下去要马上知道去设置还是去门户：卡片一画出来就问控制面一次
  useEffect(() => {
    if (portal) primeAiAccountsCapability()
  }, [portal])

  // #2862：门户后面，agent 用的是 CoTeam 管的账户。新员工还没配时第一句就会
  // 失败，所以先把这一步摆在最前面，按钮打开设置 → 智能体顶上的「模型和账户」
  //（控制面老、没有那块面板时照旧去门户）。
  const accountStep: Step[] = info?.portal
    ? [
        {
          title: t("gettingStartedAccount"),
          hint: t("gettingStartedAccountHint"),
          action: (
            <Button
              size="sm"
              variant="outline"
              className="mt-1.5"
              // 不知道是哪个智能体，不展开哪一栏；别把点击事件当成智能体传进去。
              onClick={() => openModelsAndAccounts()}
            >
              <KeyRound className="h-3.5 w-3.5" />
              {t("signInViaPortal")}
            </Button>
          ),
        },
      ]
    : []

  const steps: Step[] = [
    ...accountStep,
    {
      title: t("gettingStartedProject"),
      // The folder dialog leads with the "new project" form when the server
      // has a projects root (portal mode); otherwise it is a folder browser.
      hint: projectsRoot
        ? t("gettingStartedProjectHint", { root: projectsRoot })
        : t("gettingStartedProjectHintOpen"),
      action: (
        <Button size="sm" className="mt-1.5" onClick={onOpenProject}>
          <FolderPlus className="h-3.5 w-3.5" />
          {t("newOrOpenProject")}
        </Button>
      ),
    },
    { title: t("gettingStartedAgent"), hint: t("gettingStartedAgentHint") },
    {
      title: t("gettingStartedMessage"),
      hint: t("gettingStartedMessageHint", {
        key: formatShortcutLabel(shortcuts.send_message, isMac),
      }),
    },
  ]

  return (
    <section
      data-testid="cowork-getting-started"
      aria-labelledby="cowork-getting-started-title"
      className="rounded-xl border border-border/60 bg-muted/30 px-4 py-3"
    >
      <h2
        id="cowork-getting-started-title"
        className="text-sm font-medium text-foreground"
      >
        {t("gettingStartedTitle")}
      </h2>
      <ol className="mt-2 space-y-2.5">
        {steps.map((step, i) => (
          <li key={i} className="flex gap-2.5">
            <span
              aria-hidden
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary"
            >
              {i + 1}
            </span>
            <div className="min-w-0">
              <p className="text-sm text-foreground">{step.title}</p>
              <p className="text-xs text-muted-foreground">{step.hint}</p>
              {step.action}
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}
