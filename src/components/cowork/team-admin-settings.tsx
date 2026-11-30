"use client"

// 「设置 → 团队管理」（#1882）的外壳：兼管理员的员工看到「成员」「组」两个
// 标签，只是组长的人只看到「组」。导航里的入口和直接开地址时的「这一页不可用」
// 由设置外壳管（`settings-shell.tsx`）。「成员」的内容在 `team-admin-members.tsx`，
// 「组」的在 `team-admin-groups.tsx`。

import { useState } from "react"
import { useTranslations } from "next-intl"

import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useTeamAdminAccess } from "@/lib/cowork/admin"
import { TeamAdminGroups } from "./team-admin-groups"
import { TeamAdminMembers } from "./team-admin-members"

type TeamAdminTab = "members" | "groups"

export function TeamAdminSettings() {
  const t = useTranslations("CoworkTeam")
  const access = useTeamAdminAccess()
  const [tab, setTab] = useState<TeamAdminTab | null>(null)
  // 外壳只在能进时挂这一页；探测还没回来时先不画
  if (!access) return null
  const admin = access.admin
  const current: TeamAdminTab = admin ? (tab ?? "members") : "groups"

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-4 p-3 md:p-4">
        <section className="space-y-1">
          <h1 className="text-sm font-semibold">{t("adminTitle")}</h1>
          <p className="text-xs text-muted-foreground">
            {t("adminDescription")}
          </p>
        </section>
        <Tabs
          value={current}
          onValueChange={(value) => setTab(value as TeamAdminTab)}
        >
          <TabsList>
            {admin && (
              <TabsTrigger value="members">{t("adminTabMembers")}</TabsTrigger>
            )}
            <TabsTrigger value="groups">{t("adminTabGroups")}</TabsTrigger>
          </TabsList>
          {admin && (
            <TabsContent value="members" data-team-admin-tab="members">
              <TeamAdminMembers
                me={access.me.name}
                portalUrl={access.portalUrl}
              />
            </TabsContent>
          )}
          <TabsContent value="groups" data-team-admin-tab="groups">
            <TeamAdminGroups admin={admin} portalUrl={access.portalUrl} />
          </TabsContent>
        </Tabs>
      </div>
    </ScrollArea>
  )
}
