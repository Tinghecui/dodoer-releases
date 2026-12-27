"use client"

import { Suspense } from "react"

import { SkillsPage } from "@/components/settings/skills-page"

// 页面读地址里的参数（useSearchParams），静态导出要求外面有 Suspense
export default function SettingsSkillsPage() {
  return (
    <Suspense fallback={null}>
      <SkillsPage />
    </Suspense>
  )
}
