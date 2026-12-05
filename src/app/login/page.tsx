"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { isDesktop } from "@/lib/platform"
import {
  codegAuthHeaders,
  PROBE_TIMEOUT_MS,
  probeProxyAuthentication,
  unauthorizedSource,
} from "@/lib/transport/web-auth"
import {
  clearStoredToken,
  COWORK_SSO_TOKEN,
  lastPortalBounce,
  probeCoworkSso,
  sendToPortalLogin,
  ssoFallback,
} from "@/lib/cowork/sso"
import { COWORK_ACCOUNT_URL } from "@/lib/cowork/account"
import { COWORK_BUILD } from "@/lib/cowork/brand"
import {
  forgetCurrentShellCredential,
  hasShellCredentials,
} from "@/lib/cowork/shell-servers"
import { useCoworkText } from "@/lib/cowork/i18n"
import { noteLinkTokenIgnored, takeLinkToken } from "@/lib/cowork/token-link"
import { resumeWebAfterLogin } from "@/lib/transport/web-connection-store"

type TokenCheck =
  | { kind: "ok" }
  | { kind: "invalid" }
  | { kind: "proxy" }
  | { kind: "status"; status: number }
  | { kind: "network" }

// Validate a token by calling a lightweight API endpoint.
async function checkToken(token: string): Promise<TokenCheck> {
  // #2354：服务器一直不回时，超时后算连不上，表单不再一直停在「连接中」。
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const res = await fetch("/api/health", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...codegAuthHeaders(token),
      },
      body: "{}",
      signal: controller.signal,
    })
    if (res.ok) return { kind: "ok" }
    if (res.status === 401) {
      // A proxy in front of Codeg may refuse before the token is checked.
      return unauthorizedSource(res.headers.get("www-authenticate")) === "proxy"
        ? { kind: "proxy" }
        : { kind: "invalid" }
    }
    return { kind: "status", status: res.status }
  } catch {
    return { kind: "network" }
  } finally {
    clearTimeout(timeout)
  }
}

export default function LoginPage() {
  const router = useRouter()
  const t = useTranslations("LoginPage")
  const tConnection = useTranslations("WebConnection")
  const ct = useCoworkText()
  const [token, setToken] = useState("")
  const [failure, setFailure] = useState<TokenCheck | null>(null)
  const [loading, setLoading] = useState(false)
  // Cowork fork: the token of a sign-in link (`/login?token=<value>`, #74),
  // read once — the address no longer carries it afterwards. undefined = not
  // read yet; kept in a ref so a re-run effect (Strict Mode) still has it.
  const linkToken = useRef<string | null | undefined>(undefined)

  // Cowork portal SSO: hold the form back until the credential-less probe has
  // answered, so a proxied session never flashes the token prompt. An
  // upstream-named build shows the form right away, as upstream does.
  const [ssoChecking, setSsoChecking] = useState(
    () => !isDesktop() && COWORK_BUILD
  )

  useEffect(() => {
    document.title = t("documentTitle")
  }, [t])

  useEffect(() => {
    if (isDesktop()) return
    let cancelled = false
    if (linkToken.current === undefined) linkToken.current = takeLinkToken()
    const fromLink = linkToken.current
    if (fromLink) {
      // An explicit sign-in link wins over the portal redirect and the proxy
      // probe: check its token, with the form on screen saying so, and leave
      // it in the form with the reason should it be rejected. A Cowork build
      // first asks whether the portal already signed the browser in (#873).
      // #2185：Cowork 版在门户探测回来之前什么都不画（ssoChecking 保持
      // true），已登录时直接进工作区，不先闪一下令牌表单和「连接中」。
      const showForm = (checking: boolean) => {
        setToken(fromLink)
        setSsoChecking(false)
        setLoading(checking)
      }
      if (!COWORK_BUILD) showForm(true)
      void (async () => {
        // #873: behind the Cowork portal the proxy swaps any token for the
        // employee's real one, so every link token "passes". With a portal
        // session already valid, keep it (the probe stores the placeholder),
        // leave the link's token unused and say so — never overwrite the
        // stored credential quietly.
        if (COWORK_BUILD) {
          const probe = await probeCoworkSso()
          if (cancelled) return
          if (probe === "ok") {
            linkToken.current = null
            // Said in the workspace (LinkTokenNotice): this page has no
            // toaster and is gone the moment the workspace opens.
            noteLinkTokenIgnored()
            resumeWebAfterLogin()
            router.replace("/workspace")
            return
          }
          if (probe === "unavailable") {
            // 探测临时失败（网络错误、5xx）时说不清有没有门户会话：紧接着
            // 校验链接里的令牌，可能被网关换成真令牌而“通过”，把它写进本地
            // 凭据。只有探测明确拒绝（没有门户会话）才用链接里的令牌；这里
            // 令牌留在表单里，提示连不上服务器。
            linkToken.current = null
            showForm(false)
            setFailure({ kind: "network" })
            return
          }
          // 门户明确拒绝：亮出表单，带着链接里的令牌去校验
          showForm(true)
        }
        if (cancelled) return
        const result = await checkToken(fromLink)
        if (cancelled) return
        linkToken.current = null
        setLoading(false)
        if (result.kind === "ok") {
          localStorage.setItem("codeg_token", fromLink)
          resumeWebAfterLogin()
          router.replace("/workspace")
        } else {
          setFailure(result)
        }
      })()
      return () => {
        cancelled = true
      }
    }
    if (!COWORK_BUILD) {
      // Signed in through a proxy in front of Codeg (CODEG_AUTH=proxy-jwt),
      // there is no token to ask for.
      void probeProxyAuthentication().then((result) => {
        if (cancelled || result !== "proxy") return
        resumeWebAfterLogin()
        router.replace("/workspace")
      })
      return () => {
        cancelled = true
      }
    }
    void (async () => {
      // #1418：没有门户的服务器上，探测总是被拒；已经用令牌登录过的，先拿
      // 本地存着的令牌试一次，通过就直接进工作区（不跳门户、不写防循环
      // 标记）。被明确拒绝的令牌清掉，照旧往下走；门户的占位符不拿来试。
      let stored: string | null = null
      try {
        stored = localStorage.getItem("codeg_token")
      } catch {
        stored = null
      }
      const usable = stored && stored !== COWORK_SSO_TOKEN ? stored : null
      // #2064：iOS 壳带凭证接口时，本地令牌是壳设进来的这台记着的令牌：先拿它
      // 试，再做门户探测（探测成功会把本地令牌改写成占位符，记着的令牌就没用上）。
      // 被明确拒绝的（被吊销了）也让手机忘记它，回到正常的登录流程。
      const shellCredentials = hasShellCredentials()
      // 返回 true = 已经进工作区（或页面已经卸载），调用方不用再往下走
      const tryStored = async (): Promise<boolean> => {
        if (!usable) return false
        const result = await checkToken(usable)
        if (cancelled) return true
        if (result.kind === "ok") {
          resumeWebAfterLogin()
          router.replace("/workspace")
          return true
        }
        if (result.kind === "invalid") {
          clearStoredToken()
          if (shellCredentials) await forgetCurrentShellCredential()
          if (cancelled) return true
        }
        return false
      }
      if (shellCredentials && (await tryStored())) return
      const probe = await probeCoworkSso()
      if (cancelled) return
      if (probe === "ok") {
        resumeWebAfterLogin()
        router.replace("/workspace")
        return
      }
      if (!shellCredentials && (await tryStored())) return
      // Cowork users have no access token to type: an expired / missing
      // portal session goes back to the portal (keeps the form hidden).
      const next = ssoFallback(probe, {
        coworkBuild: COWORK_BUILD,
        manualToken: new URLSearchParams(window.location.search).has("token"),
        lastBounce: lastPortalBounce(),
        now: Date.now(),
      })
      if (next === "portal") sendToPortalLogin(COWORK_ACCOUNT_URL)
      else setSsoChecking(false)
    })()
    return () => {
      cancelled = true
    }
  }, [router])

  // Desktop users skip login entirely
  if (isDesktop()) {
    router.replace("/workspace")
    return null
  }

  if (ssoChecking) return null

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setFailure(null)
    setLoading(true)
    const result = await checkToken(token)
    setLoading(false)
    if (result.kind === "ok") {
      localStorage.setItem("codeg_token", token)
      resumeWebAfterLogin()
      router.replace("/workspace")
    } else {
      setFailure(result)
    }
  }

  const error =
    failure?.kind === "proxy"
      ? tConnection("proxySignInDescription")
      : failure?.kind === "invalid"
        ? t("invalidToken")
        : failure?.kind === "status"
          ? t("connectionFailed", { status: failure.status })
          : failure?.kind === "network"
            ? t("networkError")
            : ""

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background">
      <div className="w-full max-w-sm space-y-6 px-4">
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-bold tracking-tight">{t("brand")}</h1>
          <p className="text-sm text-muted-foreground">
            {/* #2463：CoTeam 连的是团队的服务器，不说上游「连接到桌面端」 */}
            {COWORK_BUILD ? ct("loginSubtitle") : t("subtitle")}
          </p>
        </div>

        {/* CoTeam 的主入口是门户登录：放在表单上方当主按钮，令牌表单排在下面 */}
        {COWORK_BUILD && (
          <a
            href={COWORK_ACCOUNT_URL}
            className="inline-flex h-10 w-full items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {ct("portalSignIn")}
          </a>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={t("tokenPlaceholder")}
              autoFocus
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}

          <button
            type="submit"
            disabled={!token || loading}
            className={
              // CoTeam 构建里主按钮是上面的门户登录，令牌的提交按钮退成次要样式
              COWORK_BUILD
                ? "inline-flex h-10 w-full items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium ring-offset-background transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                : "inline-flex h-10 w-full items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
            }
          >
            {loading ? t("connecting") : t("connect")}
          </button>
        </form>

        <p className="text-center text-xs text-muted-foreground">
          {/* #2463：设备令牌在团队账户页「我的设备」里建，不在「设置 → Web 服务」 */}
          {COWORK_BUILD ? ct("loginHelpText") : t("helpText")}
        </p>
      </div>
    </div>
  )
}
