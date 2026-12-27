"use client"

// 「设置 → 团队管理」（#1882）的外壳：兼管理员的员工看到「成员」「组」两个
// 标签，只是组长的人只看到「组」。控制面能替员工配 AI 账户、装智能体时（抢先版
// 7b，capabilities 有 admin_agents），兼管理员多一个「智能体」标签，「成员」展开
// 一行时多一块 AI 账户。导航里的入口和直接开地址时的「这一页不可用」由设置外壳管
// （`settings-shell.tsx`）。「成员」的内容在 `team-admin-members.tsx`，「组」的在
// `team-admin-groups.tsx`，「智能体」的在 `team-admin-agents.tsx`。

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { ScopeMarkLine } from "@/components/settings/scope-mark"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ADMIN_AGENTS_CAPABILITY, useTeamAdminAccess } from "@/lib/cowork/admin"
import { useCoworkText } from "@/lib/cowork/i18n"
import { TeamAdminAgents } from "./team-admin-agents"
import { TeamAdminGroups } from "./team-admin-groups"
import { TeamAdminMembers } from "./team-admin-members"

type TeamAdminTab = "members" | "groups" | "agents"

interface TeamAdminPerson {
  name: string
  label: string
  disabled: boolean
}

/** 改了会影响到的同事叫什么：不算自己和停用的，一个人在几个组里只算一次。 */
function affectedColleagues(
  members: readonly TeamAdminPerson[],
  me: string | undefined
): string[] {
  const names = new Map<string, string>()
  for (const { name, label, disabled } of members) {
    if (name !== me && !disabled) names.set(name, label.trim() || name)
  }
  return [...names.values()]
}

export function TeamAdminSettings() {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  const access = useTeamAdminAccess()
  const [tab, setTab] = useState<TeamAdminTab | null>(null)
  // 标题旁的标记画真的同事：「成员」「组」读到了名单就告诉这里，不另外去读
  const [members, setMembers] = useState<readonly TeamAdminPerson[]>([])
  const me = access?.me.name
  const people = useMemo(() => affectedColleagues(members, me), [members, me])
  // 外壳只在能进时挂这一页；探测还没回来时先不画
  if (!access) return null
  const admin = access.admin
  const agents = admin && access.capabilities.includes(ADMIN_AGENTS_CAPABILITY)
  const current: TeamAdminTab = admin ? (tab ?? "members") : "groups"

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-4 p-3 md:p-4">
        <section className="space-y-1">
          <ScopeMarkLine kind="others" people={people}>
            <h1 className="text-sm font-semibold">{t("adminTitle")}</h1>
          </ScopeMarkLine>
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
            {agents && (
              <TabsTrigger value="agents">{ct("adminAgentsTab")}</TabsTrigger>
            )}
          </TabsList>
          {admin && (
            <TabsContent value="members" data-team-admin-tab="members">
              <TeamAdminMembers
                me={access.me.name}
                portalUrl={access.portalUrl}
                aiAccounts={agents}
                onUsers={setMembers}
              />
            </TabsContent>
          )}
          <TabsContent value="groups" data-team-admin-tab="groups">
            <TeamAdminGroups
              admin={admin}
              portalUrl={access.portalUrl}
              onMembers={admin ? undefined : setMembers}
            />
          </TabsContent>
          {agents && (
            <TabsContent value="agents" data-team-admin-tab="agents">
              <TeamAdminAgents portalUrl={access.portalUrl} />
            </TabsContent>
          )}
        </Tabs>
      </div>
    </ScrollArea>
  )
}
