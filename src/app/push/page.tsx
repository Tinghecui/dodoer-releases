"use client"

import { Suspense, useCallback, useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"
import { PushWorkspace } from "@/components/layout/push-workspace"
import { AppTitleBar } from "@/components/layout/app-title-bar"
import { MobileBackButton } from "@/components/layout/mobile-back-button"
import { AppToaster } from "@/components/ui/app-toaster"
import { getFolder } from "@/lib/api"
import type { FolderDetail } from "@/lib/types"
import { RemoteConnectionGate } from "@/contexts/remote-connection-context"
import { brandTitle } from "@/lib/cowork/brand"
import { closeAppWindow, isDesktop } from "@/lib/platform"
import { isInPageContext } from "@/lib/in-page-navigation"

const TOAST_DURATION_MS = 6000

interface FolderLoadState {
  loadedId: number | null
  folder: FolderDetail | null
  error: string | null
}

function PushPageInner() {
  const t = useTranslations("Folder.pushWindow")
  const tCommit = useTranslations("CommitPage")
  const searchParams = useSearchParams()
  const [state, setState] = useState<FolderLoadState>({
    loadedId: null,
    folder: null,
    error: null,
  })

  // Desktop closes the window; so does a browser, for the window the app
  // opened. A tab that won't close (the user opened this link themselves)
  // gets the confirmation the closing window makes unnecessary.
  // 在当前页里打开的（手机布局，#1354）：「关掉」是返回上一页，返回前就发提示，
  // 回去的那一页挂着的提示区会把它补显示出来，用户看得到推送成功了。
  const handlePushed = useCallback(() => {
    const inPage = !isDesktop() && isInPageContext()
    if (inPage) toast.success(t("toasts.pushSuccess"))
    void closeAppWindow().then((closed) => {
      if (!closed && !inPage) toast.success(t("toasts.pushSuccess"))
    })
  }, [t])

  const folderId = Number(searchParams.get("folderId") ?? "0")
  const normalizedFolderId = Number.isFinite(folderId) ? folderId : 0
  // Set when the window was opened for a specific branch (the branch selector's
  // per-branch push); absent means "whatever is checked out".
  const initialBranch = searchParams.get("branch") || null
  const hasValidFolderId = normalizedFolderId > 0
  const loading = hasValidFolderId && state.loadedId !== normalizedFolderId
  const folder = state.loadedId === normalizedFolderId ? state.folder : null
  const error = state.loadedId === normalizedFolderId ? state.error : null

  useEffect(() => {
    if (!hasValidFolderId) return

    let cancelled = false

    getFolder(normalizedFolderId)
      .then((detail) => {
        if (!cancelled) {
          setState({
            loadedId: normalizedFolderId,
            folder: detail,
            error: null,
          })
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setState({
            loadedId: normalizedFolderId,
            folder: null,
            error: String(err),
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [hasValidFolderId, normalizedFolderId])

  const pageTitle = folder ? `${t("title")} · ${folder.name}` : t("title")

  useEffect(() => {
    document.title = brandTitle(pageTitle)
  }, [pageTitle])

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      <AppTitleBar
        left={<MobileBackButton />}
        center={
          <div className="text-sm font-semibold tracking-tight">
            {t("title")}
            {hasValidFolderId && folder ? ` · ${folder.name}` : ""}
          </div>
        }
      />

      <main className="min-h-0 flex-1">
        {!hasValidFolderId ? (
          <div className="rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {tCommit("invalidFolderId")}
          </div>
        ) : loading ? (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          </div>
        ) : error ? (
          <div className="rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        ) : folder ? (
          <PushWorkspace
            folderPath={folder.path}
            folderName={folder.name}
            folderId={folder.id}
            initialBranch={initialBranch}
            onPushed={handlePushed}
          />
        ) : null}
      </main>

      <AppToaster
        position="bottom-right"
        duration={TOAST_DURATION_MS}
        closeButton
      />
    </div>
  )
}

export default function PushPage() {
  return (
    <Suspense>
      <RemoteConnectionGate>
        <PushPageInner />
      </RemoteConnectionGate>
    </Suspense>
  )
}
