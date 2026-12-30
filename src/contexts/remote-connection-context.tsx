"use client"

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { Loader2, LogIn, Monitor } from "lucide-react"
import { useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  clearRemoteDesktopTransport,
  configureRemoteDesktopTransport,
  getTransport,
  updateRemoteDesktopTransportTarget,
} from "@/lib/transport"
import type { RemoteDesktopTransport } from "@/lib/transport/remote-desktop-transport"
import { RemoteConnectionStatus } from "@/components/connection/remote-connection-status"
import { isLocalChildDaemon } from "@/lib/transport/local-daemon"
import type { LocalDaemonTransport } from "@/lib/transport/local-daemon-transport"
import { resetBackendScopedStores } from "@/stores/backend-scoped-store-reset"
import {
  getRemoteWorkspaceConnection,
  listenRemoteConnectionChanged,
  listenRemoteConnectionTokenUpdated,
  openLocalWorkspace,
} from "@/lib/remote-workspace"
import { toErrorMessage } from "@/lib/app-error"
import { isDesktop, openUrl } from "@/lib/platform"
import type { RemoteWorkspaceConnection } from "@/lib/types"
import { COWORK_ACCOUNT_URL } from "@/lib/cowork/account"
import { getCachedCoworkInfo, isCoworkInfoLoaded } from "@/lib/cowork/info"
import { useCoworkText } from "@/lib/cowork/i18n"

interface RemoteConnectionContextValue {
  connection: RemoteWorkspaceConnection | null
  expired: boolean
  markExpired: () => void
}

interface RemoteConnectionState {
  connection: RemoteWorkspaceConnection | null
  loadedId: number | null
  loadedWindowId: string | null
  error: string | null
  expired: boolean
  /** 令牌在钥匙串里没读出来，和过期分开说 */
  tokenUnreadable: boolean
}

const RemoteConnectionContext =
  createContext<RemoteConnectionContextValue | null>(null)

function createFallbackRemoteWindowId() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `rw-${globalThis.crypto.randomUUID()}`
  }
  return `rw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function useRemoteConnection() {
  return useContext(RemoteConnectionContext)
}

/**
 * Best-effort reset of the backend-scoped module stores when the realm's backend
 * identity changes. A PASSIVE post-render effect (fires after commit, not a
 * render gate) that skips the initial mount, so today — where the identity is
 * immutable per realm (see the gate) — it never fires. Clears store STATE only;
 * it does NOT cancel in-flight backend fetches. Exported for tests; used only by
 * `RemoteConnectionGate`.
 */
export function useResetBackendScopedStoresOnIdentityChange(
  backendKey: string
): void {
  const prevKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const prev = prevKeyRef.current
    prevKeyRef.current = backendKey
    if (prev !== null && prev !== backendKey) {
      resetBackendScopedStores()
    }
  }, [backendKey])
}

/**
 * A remote window the gate cannot let through: the connection could not be
 * loaded, or its credentials expired. Nothing of the workspace is rendered —
 * no status bar, so no Quick actions — and Windows has no application menu,
 * so this screen carries the way back to the local workspace itself.
 *
 * #2462：令牌失效、令牌读不到的两页还带「重新登录」（`relogin` 给了连接的地址时）：
 * 在系统浏览器里打开团队的登录页，登录后点「在桌面 app 里打开」，换好的令牌经
 * `remote-connection://token-updated` 回到这个窗口，gate 重读连接、自己恢复。
 *
 * Desktop only: a web client has no local workspace window to bring up.
 */
function RemoteConnectionDeadEnd({
  message,
  relogin,
}: {
  message: string
  relogin?: { baseUrl: string }
}) {
  return (
    <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-background p-6 text-center text-sm">
      <p className="text-destructive">{message}</p>
      {relogin && <ReloginButton baseUrl={relogin.baseUrl} />}
      {isDesktop() && <OpenLocalWorkspaceButton />}
    </div>
  )
}

/**
 * 死路页上该不该给「重新登录」：只在桌面窗口里，而且服务器没有明说自己没有门户
 * （读到过 `cowork_info`、`portal` 不是真的，就是没有门户的服务器，`/_cowork/account`
 * 在那边打不开，文案和按钮照旧）。令牌读不到时根本连不上服务器、读不到
 * `cowork_info`，这种「不知道」按有门户算：这种连接几乎都是从门户一键连上的。
 *
 * 不看 `COWORK_BUILD`：桌面安装包按 `NEXT_PUBLIC_PRODUCT_NAME=dodoer` 编，
 * `COWORK_BUILD` 在桌面上总是 false，按它判断按钮就永远不出来。
 */
function reloginOffered(): boolean {
  if (!isDesktop()) return false
  if (!isCoworkInfoLoaded()) return true
  return getCachedCoworkInfo()?.portal === true
}

/** `<连接地址>/_cowork/account`：nginx 把它带到门户的账户页，没登录先到登录页。 */
function coworkAccountUrlOf(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${COWORK_ACCOUNT_URL}`
}

function ReloginButton({ baseUrl }: { baseUrl: string }) {
  const ct = useCoworkText()
  const [failure, setFailure] = useState<string | null>(null)

  const handleClick = () => {
    setFailure(null)
    openUrl(coworkAccountUrlOf(baseUrl)).catch((err) =>
      setFailure(toErrorMessage(err))
    )
  }

  return (
    <>
      <Button size="sm" onClick={handleClick}>
        <LogIn />
        {ct("remoteRelogin")}
      </Button>
      {failure !== null && (
        <p role="alert" className="text-xs text-destructive">
          {ct("remoteReloginFailed", { message: failure })}
        </p>
      )}
    </>
  )
}

function OpenLocalWorkspaceButton() {
  const t = useTranslations("RemoteWorkspace")
  // Said here rather than in a toast: the window's toaster belongs to the
  // workspace this screen replaces.
  const [failure, setFailure] = useState<string | null>(null)

  const handleClick = () => {
    setFailure(null)
    openLocalWorkspace().catch((err) => setFailure(toErrorMessage(err)))
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={handleClick}>
        <Monitor />
        {t("openLocalWorkspace")}
      </Button>
      {failure !== null && (
        <div role="alert" className="text-xs">
          <p className="text-destructive">{t("openLocalFailed")}</p>
          <p className="text-muted-foreground">{failure}</p>
        </div>
      )}
    </>
  )
}

export function RemoteConnectionGate({ children }: { children: ReactNode }) {
  const t = useTranslations("RemoteWorkspace")
  const ct = useCoworkText()
  const searchParams = useSearchParams()
  const rawId = searchParams.get("remoteConnectionId")
  const remoteConnectionId = rawId ? Number(rawId) : null
  const fallbackRemoteWindowId = useMemo(
    () => createFallbackRemoteWindowId(),
    []
  )
  const remoteWindowId =
    searchParams.get("remoteWindowId") || fallbackRemoteWindowId
  const [state, setState] = useState<RemoteConnectionState>({
    connection: null,
    loadedId: null,
    loadedWindowId: null,
    error: null,
    expired: false,
    tokenUnreadable: false,
  })
  // 门户重新连接换了令牌时加一，让下面的加载 effect 重读一次连接
  const [reloadNonce, setReloadNonce] = useState(0)
  const stuck = state.tokenUnreadable || state.expired
  const stuckRef = useRef(stuck)
  useEffect(() => {
    stuckRef.current = stuck
  }, [stuck])

  // 读不到钥匙串、令牌过期的窗口是死胡同页，transport 没配或已被拒，
  // 不会自己再连。门户「在桌面版打开」存好新令牌后会发事件，这里重读一次。
  // 正常连着的窗口不动：不打断它，transport 下次重连自己换令牌。
  useEffect(() => {
    if (remoteConnectionId === null || !Number.isFinite(remoteConnectionId)) {
      return
    }
    let disposed = false
    let unlisten: (() => void) | null = null
    listenRemoteConnectionTokenUpdated((connectionId) => {
      if (connectionId !== remoteConnectionId || !stuckRef.current) return
      setReloadNonce((n) => n + 1)
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [remoteConnectionId])

  // #3448：连接在「管理服务器」里改了名字、地址。停在死胡同页的照旧整个重读；
  // 正常连着的只重读连接换上新名字和地址，不重建 transport：本机代理已经把
  // 事件连接换到新地址，界面照常重连、补齐，标签和没发的草稿都在。
  useEffect(() => {
    if (remoteConnectionId === null || !Number.isFinite(remoteConnectionId)) {
      return
    }
    let disposed = false
    let unlisten: (() => void) | null = null
    listenRemoteConnectionChanged(({ id }) => {
      if (id !== remoteConnectionId) return
      if (stuckRef.current) {
        setReloadNonce((n) => n + 1)
        return
      }
      getRemoteWorkspaceConnection(remoteConnectionId)
        .then((next) => {
          if (disposed) return
          updateRemoteDesktopTransportTarget({
            name: next.name,
            baseUrl: next.base_url,
          })
          setState((prev) =>
            prev.loadedId === remoteConnectionId && prev.connection
              ? { ...prev, connection: next }
              : prev
          )
        })
        .catch(() => {})
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [remoteConnectionId])

  useEffect(() => {
    if (remoteConnectionId === null || !Number.isFinite(remoteConnectionId)) {
      clearRemoteDesktopTransport()
      return
    }

    let cancelled = false
    clearRemoteDesktopTransport()

    getRemoteWorkspaceConnection(remoteConnectionId)
      .then((next) => {
        if (cancelled) return
        // 钥匙串没读出来（弹框被拒绝）：令牌是空的，连上去只会被远端拒绝、
        // 被说成过期。不配 transport，直接说读不到钥匙串。
        if (next.token_unreadable) {
          setState({
            connection: next,
            loadedId: remoteConnectionId,
            loadedWindowId: remoteWindowId,
            error: null,
            expired: false,
            tokenUnreadable: true,
          })
          return
        }
        configureRemoteDesktopTransport({
          id: next.id,
          name: next.name,
          baseUrl: next.base_url,
          token: next.token,
          windowInstanceId: remoteWindowId,
          // Only a refused token. A socket that is down keeps the workspace
          // mounted while it retries; `RemoteConnectionStatus` shows that.
          onUnauthorized: () =>
            setState((prev) => ({ ...prev, expired: true })),
        })
        setState({
          connection: next,
          loadedId: remoteConnectionId,
          loadedWindowId: remoteWindowId,
          error: null,
          expired: false,
          tokenUnreadable: false,
        })
      })
      .catch((err) => {
        if (cancelled) return
        clearRemoteDesktopTransport()
        setState({
          connection: null,
          loadedId: remoteConnectionId,
          loadedWindowId: remoteWindowId,
          error: toErrorMessage(err),
          expired: false,
          tokenUnreadable: false,
        })
      })

    return () => {
      cancelled = true
    }
  }, [remoteConnectionId, remoteWindowId, reloadNonce])

  // ── Backend-identity invariant ─────────────────────────────────────────────
  // A workspace realm's backend identity — (remoteConnectionId, remoteWindowId),
  // both born from the URL — does not change for the realm's lifetime via any
  // SUPPORTED navigation path. It is enforced structurally, not asserted:
  // `open_remote_workspace` opens/focuses a distinct `remote-workspace-{id}`
  // window per connection (each its own JS realm), the main window is always
  // local, the web build hides the remote-workspace UI (isDesktop gate), and
  // `DeepLinkBootstrap` strips only deep-link params (folderId / conversationId),
  // which never coexist with the remote identity params in a `workspace?…` URL.
  // (settings / git windows are separate labels per remote id — different realms,
  // not in-place switches.) So the backend-scoped module singletons (workspace /
  // tab / conversation-runtime stores, and the remote transport itself) are
  // correctly scoped per realm — the old per-window Providers relied on exactly
  // this same window boundary.
  //
  // The guard below makes that invariant EXPLICIT: if the identity ever changes
  // within a live realm it best-effort resets the backend-scoped store STATE. It
  // is a TRIPWIRE, not a complete live-switch solution — it never fires today. A
  // real in-place backend switcher would additionally need to: epoch-invalidate
  // in-flight store fetches (this reset clears state but can't stop an in-flight
  // backend-A fetch from re-committing — see `resetConversationRuntimeStore` and
  // app-workspace `fetchFolders` / `refreshConversations`), reconfigure the
  // transport, handle the acp-agents refcount, and gate rendering (this is a
  // passive post-render effect, so a remote→local switch — which shows no loading
  // gate — would paint one stale commit before the reset runs).
  const backendKey = `${remoteConnectionId ?? "local"}::${remoteWindowId}`
  useResetBackendScopedStoresOnIdentityChange(backendKey)

  const value = useMemo(
    () => ({
      connection: state.connection,
      expired: state.expired,
      markExpired: () => setState((prev) => ({ ...prev, expired: true })),
    }),
    [state.connection, state.expired]
  )

  const hasRemoteConnection =
    remoteConnectionId !== null && Number.isFinite(remoteConnectionId)
  const loadedCurrentRemoteWindow =
    state.loadedId === remoteConnectionId &&
    state.loadedWindowId === remoteWindowId
  const loading = hasRemoteConnection && !loadedCurrentRemoteWindow
  const error =
    hasRemoteConnection && loadedCurrentRemoteWindow ? state.error : null
  const expired =
    hasRemoteConnection && loadedCurrentRemoteWindow ? state.expired : false
  const tokenUnreadable =
    hasRemoteConnection && loadedCurrentRemoteWindow
      ? state.tokenUnreadable
      : false
  const connection =
    hasRemoteConnection && loadedCurrentRemoteWindow ? state.connection : null

  if (loading) {
    return (
      <div className="flex h-dvh items-center justify-center bg-background text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        {t("loadingConnection")}
      </div>
    )
  }

  if (error) {
    return (
      <RemoteConnectionDeadEnd
        message={t("connectionLoadFailed", { message: error })}
      />
    )
  }

  // 「重新登录」要的地址和名字从 state 里拿：死路页不挂 context
  const relogin =
    (tokenUnreadable || expired) && connection && reloginOffered()
      ? { baseUrl: connection.base_url }
      : undefined

  if (tokenUnreadable) {
    const name = connection?.name ?? ""
    return (
      <RemoteConnectionDeadEnd
        message={
          relogin
            ? ct("remoteReloginTokenUnreadable", { name })
            : t("connectionTokenUnreadable", { name })
        }
        relogin={relogin}
      />
    )
  }

  if (expired) {
    const name = connection?.name ?? ""
    return (
      <RemoteConnectionDeadEnd
        message={
          relogin
            ? ct("remoteReloginExpired", { name })
            : t("connectionExpired", { name })
        }
        relogin={relogin}
      />
    )
  }

  return (
    <RemoteConnectionContext.Provider value={value}>
      {children}
      {hasRemoteConnection ? (
        <RemoteConnectionStatus
          transport={getTransport() as RemoteDesktopTransport}
        />
      ) : (
        // #2446：本机窗口的 daemon 是子进程时，走的是同一套代理重连，
        // 内置服务断了也要提示；daemon 在 app 里或没有 daemon 时不挂。
        isLocalChildDaemon() && (
          <RemoteConnectionStatus
            transport={getTransport() as LocalDaemonTransport}
            variant="local"
          />
        )
      )}
    </RemoteConnectionContext.Provider>
  )
}
