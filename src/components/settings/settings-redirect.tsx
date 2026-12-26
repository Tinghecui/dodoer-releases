"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"

/**
 * 一个设置页搬走以后，旧地址跳到新地址。查询串原样带上（桌面窗口靠
 * `?remoteConnectionId=` 认是哪台服务器）；用替换，不加历史，按「返回」不会
 * 又被弹回来。成了别的页的一个标签时给 `tab`，旧地址自己带的 `tab` 不算数。
 */
export function SettingsRedirect({
  to,
  tab,
}: {
  to: `/settings/${string}`
  tab?: string
}) {
  const router = useRouter()
  useEffect(() => {
    const { search } = window.location
    if (!tab) {
      router.replace(`${to}${search}`)
      return
    }
    const params = new URLSearchParams(search)
    params.set("tab", tab)
    router.replace(`${to}?${params.toString()}`)
  }, [router, to, tab])
  return null
}
