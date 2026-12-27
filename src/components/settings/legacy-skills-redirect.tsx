"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"

import { legacySkillsRedirect } from "@/lib/skills-routes"

/**
 * 旧的「技能包」「专家」「科学研究」「办公工具」页都并进了「技能」。静态导出
 * 不支持动态路由，这几个页面文件留着当跳转页：按旧地址跳到新页面上对应的
 * 位置，其他参数（比如 ?remoteConnectionId=N）原样带上。
 */
export function LegacySkillsRedirect() {
  const router = useRouter()
  useEffect(() => {
    if (typeof window === "undefined") return
    router.replace(
      legacySkillsRedirect(window.location.pathname, window.location.search)
    )
  }, [router])
  return null
}
