import { act, fireEvent, render, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { GettingStartedCard } from "./getting-started-card"
import {
  aiAccountsCapable,
  resetAiAccountsCapabilityForTests,
} from "@/lib/cowork/ai-accounts"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import type { FolderDetail } from "@/lib/types"

const env = vi.hoisted(() => ({
  cowork: true,
  projectsRoot: "/home/bob/projects" as string | null,
  portal: false,
  dialog: [] as boolean[],
  opened: [] as string[],
  capabilities: ["ai_accounts"] as string[],
  settings: [] as unknown[][],
}))

vi.mock("@/lib/cowork/brand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cowork/brand")>()
  return {
    ...actual,
    get COWORK_BUILD() {
      return env.cowork
    },
  }
})
vi.mock("@/lib/cowork/info", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/info")>()),
  useCoworkInfo: () =>
    env.projectsRoot || env.portal
      ? { projectsRoot: env.projectsRoot, portal: env.portal }
      : null,
}))
// 不替换 openCoworkAiAccounts，只截住最后打开的地址：按钮点下去的点击事件
// 不能被当成智能体参数，地址要是不带智能体的 #ai-accounts（#2993）。
vi.mock("@/lib/cowork/team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cowork/team")>()),
  callCoworkTeam: async () => ({ capabilities: env.capabilities }),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  openSettingsWindow: async (...args: unknown[]) => {
    env.settings.push(args)
  },
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isRemoteDesktopWindow: () => false,
  openUrl: async (url: string) => {
    env.opened.push(url)
  },
}))
vi.mock("@/components/layout/workspace-folder-dialog", () => ({
  WorkspaceFolderDialog: ({ open }: { open: boolean }) => {
    env.dialog.push(open)
    return open ? <div data-testid="folder-dialog" /> : null
  },
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => false }))

function folder(id: number): FolderDetail {
  return { id, name: `p${id}`, path: `/p/${id}` } as unknown as FolderDetail
}

function renderCard(locale: "en" | "zh-CN" = "zh-CN") {
  return render(
    <NextIntlClientProvider locale={locale} messages={{}}>
      <GettingStartedCard />
    </NextIntlClientProvider>
  )
}

describe("GettingStartedCard (AI QA #93)", () => {
  beforeEach(() => {
    resetAppWorkspaceStore()
    useAppWorkspaceStore.setState({ folders: [], foldersHydrated: true })
    env.cowork = true
    env.projectsRoot = "/home/bob/projects"
    env.portal = false
    env.dialog = []
    env.opened = []
    env.capabilities = ["ai_accounts"]
    env.settings = []
    resetAiAccountsCapabilityForTests()
  })

  it("shows the three first steps while there is no project", () => {
    const view = renderCard()
    const card = view.getByTestId("cowork-getting-started")
    const steps = card.querySelectorAll("li")
    expect(steps).toHaveLength(3)
    expect(steps[0].textContent).toContain("新建或打开一个项目")
    expect(steps[0].textContent).toContain("/home/bob/projects")
    expect(steps[1].textContent).toContain("选一个智能体")
    expect(steps[2].textContent).toContain("发出第一条消息")
    // The send key comes from the shortcut settings (Enter by default).
    expect(steps[2].textContent).toContain("Enter")
  })

  it("behind the portal, starts with setting up models & accounts — in Settings (#2862)", async () => {
    env.portal = true
    const view = renderCard()
    const steps = view
      .getByTestId("cowork-getting-started")
      .querySelectorAll("li")
    expect(steps).toHaveLength(4)
    expect(steps[0].textContent).toContain("先配好模型和账户")
    expect(steps[0].textContent).not.toContain("门户")
    expect(steps[1].textContent).toContain("新建或打开一个项目")
    await waitFor(() => expect(aiAccountsCapable()).toBe(true))
    fireEvent.click(view.getByRole("button", { name: "配置模型和账户" }))
    // 不知道是哪个智能体：进设置 → 智能体，不带智能体
    expect(env.settings).toEqual([["agents", { agentType: null }]])
    expect(env.opened).toEqual([])
  })

  it("behind a portal whose control plane has no ai_accounts, the button still opens the portal's page", async () => {
    env.portal = true
    env.capabilities = []
    const view = renderCard()
    await waitFor(() => expect(aiAccountsCapable()).toBe(false))
    fireEvent.click(view.getByRole("button", { name: "配置模型和账户" }))
    expect(env.opened).toEqual(["/_cowork/account#ai-accounts"])
    expect(env.settings).toEqual([])
  })

  it("without the portal, has no account step (#2862)", () => {
    const view = renderCard("en")
    expect(view.getByTestId("cowork-getting-started").textContent).not.toMatch(
      /account/i
    )
    expect(
      view.queryByRole("button", { name: "Set up models & accounts" })
    ).toBeNull()
  })

  it("opens the new / open project dialog from the first step", () => {
    const view = renderCard()
    expect(view.queryByTestId("folder-dialog")).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "新建或打开项目" }))
    expect(view.getByTestId("folder-dialog")).not.toBeNull()
  })

  it("says to open a folder when the server has no projects root", () => {
    env.projectsRoot = null
    const view = renderCard("en")
    expect(view.getByTestId("cowork-getting-started").textContent).toContain(
      "A project is a folder"
    )
  })

  it("goes away once the first project is open, keeping an open dialog", () => {
    const view = renderCard()
    fireEvent.click(view.getByRole("button", { name: "新建或打开项目" }))
    act(() => useAppWorkspaceStore.setState({ folders: [folder(1)] }))
    expect(view.queryByTestId("cowork-getting-started")).toBeNull()
    // The dialog is still on its second page; its "Done" lands the user in
    // the new project, so it must not unmount with the steps.
    expect(view.getByTestId("folder-dialog")).not.toBeNull()
  })

  it("renders nothing with a project, before folders load, or outside Cowork", () => {
    useAppWorkspaceStore.setState({ folders: [folder(1)] })
    expect(renderCard().container.innerHTML).toBe("")

    useAppWorkspaceStore.setState({ folders: [], foldersHydrated: false })
    expect(renderCard().container.innerHTML).toBe("")

    useAppWorkspaceStore.setState({ foldersHydrated: true })
    env.cowork = false
    expect(renderCard().container.innerHTML).toBe("")
  })
})
