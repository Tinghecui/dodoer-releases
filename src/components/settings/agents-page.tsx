"use client"

// 设置 → 智能体：原来的「智能体」和「模型供应商」合成的一页，各是一个标签。
// 不看的那一边不挂着：切回来时重新读，刚加的供应商马上能选。

import { useState } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"

import { AgentAccountsSection } from "@/components/cowork/ai-accounts-panel"
import { AcpAgentSettings } from "@/components/settings/acp-agent-settings"
import { ModelProviderSettings } from "@/components/settings/model-provider-settings"
import { ScopeMarkLine } from "@/components/settings/scope-mark"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  agentsTabSearch,
  normalizeAgentsTab,
  type AgentsTab,
} from "@/lib/agents-routes"
import { aiAccountsCapable } from "@/lib/cowork/ai-accounts"
import { openModelsAndAccounts } from "@/lib/cowork/sign-in"
import { leaveWithGuard } from "@/lib/leave-guard"

// Tabs 自带的选中样式用的是 `data-active:`，Radix 给的是
// `data-state="active"`，所以选中的样子要在这里再写一遍。
const TRIGGER_ACTIVE =
  "data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm"

export function AgentsPage() {
  const t = useTranslations("AcpAgentSettings")
  const tProviders = useTranslations("ModelProviderSettings")
  const router = useRouter()
  const pathname = usePathname()
  const search = useSearchParams().toString()

  // 点了标签以本地状态为准，地址随后跟上。地址自己变了就跟着地址走：手机上
  // 「管理模型和账户」、状态栏的「登录」换的是当前页的地址，不跟着走会停在
  // 原来的标签上。
  const [view, setView] = useState(() => ({ search, tab: tabOf(search) }))
  if (view.search !== search) setView({ search, tab: tabOf(search) })

  const showTab = (tab: AgentsTab) =>
    // 有没保存的改动时先问
    leaveWithGuard(() => {
      setView({ search, tab })
      router.replace(`${pathname}${agentsTabSearch(search, tab)}`)
    })

  return (
    <div className="flex h-full flex-col">
      <ScopeMarkLine
        kind="account"
        className="shrink-0 items-center px-3 pt-3 md:px-4 md:pt-4"
      >
        <h2 className="text-base font-semibold">{t("title")}</h2>
      </ScopeMarkLine>

      <Tabs
        value={view.tab}
        onValueChange={(next) => showTab(normalizeAgentsTab(next))}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="shrink-0 px-3 pt-3 md:px-4">
          <TabsList className="w-fit">
            <TabsTrigger value="agents" className={TRIGGER_ACTIVE}>
              {t("title")}
            </TabsTrigger>
            <TabsTrigger value="providers" className={TRIGGER_ACTIVE}>
              {tProviders("sectionTitle")}
            </TabsTrigger>
          </TabsList>
        </div>

        {/* Cowork（#2993、抢先版 7a）：门户模式下顶上是 AI 账户面板（控制面老、
            没有这组命令时照旧是去门户的说明）。放在智能体设置的滚动区域外面，
            不盖住下面列表的标题和按钮；非门户时它不渲染。
            它展开以后很高，窗口又矮时（手机、手机横屏、最小的桌面窗口）下面的
            列表和详情会被压得只剩一条：给它们留够高度，放不下时整个标签往下滚。
            不按宽度分：手机横屏的宽度过了 768。 */}
        <TabsContent
          value="agents"
          className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto"
        >
          <AgentAccountsSection />
          <div className="min-h-[28rem] flex-1">
            <AcpAgentSettings />
          </div>
        </TabsContent>

        <TabsContent value="providers" className="mt-0 min-h-0 flex-1">
          <ModelProviderSettings
            // 账户就在旁边那个标签里；控制面太老、那里没有面板时照旧去门户
            onManageAccounts={() =>
              aiAccountsCapable() === false
                ? openModelsAndAccounts()
                : showTab("agents")
            }
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function tabOf(search: string): AgentsTab {
  return normalizeAgentsTab(new URLSearchParams(search).get("tab"))
}
