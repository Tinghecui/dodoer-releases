"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"
import { isDesktop } from "@/lib/platform"
import { AppBootLoading } from "@/components/layout/app-boot-loading"
import {
  codegAuthHeaders,
  PROBE_TIMEOUT_MS,
  probeProxyAuthentication,
  unauthorizedSource,
} from "@/lib/transport/web-auth"
import { COWORK_BUILD } from "@/lib/cowork/brand"
import { tryCoworkSso } from "@/lib/cowork/sso"

export default function Page() {
  const router = useRouter()
  useEffect(() => {
    if (isDesktop()) {
      router.replace("/workspace")
      return
    }
    // Web mode: validate token before entering app
    const token = localStorage.getItem("codeg_token")
    if (!token) {
      if (COWORK_BUILD) {
        // Behind the Cowork portal the proxy authenticates us: enter directly
        // with the placeholder token instead of asking for the real one.
        void tryCoworkSso().then((ok) =>
          router.replace(ok ? "/workspace" : "/login")
        )
        return
      }
      // A proxy in front of Codeg may have signed the user in already
      // (CODEG_AUTH=proxy-jwt); an unreachable server leaves that to the
      // in-app connection dialog, as with a token.
      void probeProxyAuthentication().then((result) => {
        router.replace(result === "unauthorized" ? "/login" : "/workspace")
      })
      return
    }
    // Verify token is still valid. 服务器收了请求却一直不回时，最多等
    // PROBE_TIMEOUT_MS 就真正取消请求（#2689），按「连不上」走下面的 .catch
    // 进工作区；取消以后晚到的 401 也不会再把令牌清掉。
    let cancelled = false
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
    fetch("/api/health", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...codegAuthHeaders(token),
      },
      body: "{}",
      signal: controller.signal,
    })
      .then((res) => {
        clearTimeout(timeout)
        if (cancelled) return
        if (res.ok) {
          router.replace("/workspace")
          return
        }
        if (
          res.status === 401 &&
          unauthorizedSource(res.headers.get("www-authenticate")) === "codeg"
        ) {
          // Token genuinely rejected → clear it and re-authenticate.
          localStorage.removeItem("codeg_token")
          router.replace("/login")
          return
        }
        // Server reachable but unhealthy (5xx / proxy error), or a proxy in
        // front of Codeg refused (its own session expired). Keep the token
        // and enter the app; the in-app connection dialog handles recovery
        // instead of bouncing a valid session to /login.
        router.replace("/workspace")
      })
      .catch(() => {
        clearTimeout(timeout)
        if (cancelled) return
        // Server unreachable (restart, network blip, sleep/wake). The token is
        // almost certainly still valid — don't discard it. Enter the workspace
        // and let WebConnectionGuard surface the offline state and recover.
        router.replace("/workspace")
      })
    return () => {
      // 页面卸载了（或开发模式下 effect 重跑）：取消请求，结果不再跳转
      cancelled = true
      clearTimeout(timeout)
      controller.abort()
    }
  }, [router])
  // 跳转之前一直显示启动时的加载画面（#2689）：iOS 壳靠它的
  // data-codeg-boot 标记判断页面是不是还卡着，空白页会让壳以为已经好了。
  return <AppBootLoading />
}
