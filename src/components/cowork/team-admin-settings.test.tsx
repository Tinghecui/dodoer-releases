import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))

import { resetTeamAdminAccessForTests } from "@/lib/cowork/admin"
import { TeamAdminSettings } from "./team-admin-settings"

// 账户都是编的：alice（爱丽丝），组「预发测试组」编号 1。
const STATUS = {
  applicable: true,
  enabled: true,
  me: { name: "alice", label: "爱丽丝" },
  leaderOf: [],
  portalUrl: null,
}

function renderPage(status: unknown) {
  env.call.mockResolvedValue(status)
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeamAdminSettings />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  env.call.mockReset()
  resetTeamAdminAccessForTests()
})

describe("团队管理页的两个标签（#1882）", () => {
  it("兼管理员的员工：成员、组两个标签，先看成员", async () => {
    renderPage({ ...STATUS, admin: true })
    const members = await screen.findByRole("tab", {
      name: en.CoworkTeam.adminTabMembers,
    })
    expect(members).toHaveAttribute("aria-selected", "true")
    expect(
      screen.getByRole("tab", { name: en.CoworkTeam.adminTabGroups })
    ).toBeInTheDocument()
    expect(screen.getByText(en.CoworkTeam.adminTitle)).toBeInTheDocument()
  })

  it("只是组长：只有组这一个标签", async () => {
    renderPage({ ...STATUS, leaderOf: [{ id: 1, name: "预发测试组" }] })
    const groups = await screen.findByRole("tab", {
      name: en.CoworkTeam.adminTabGroups,
    })
    expect(groups).toHaveAttribute("aria-selected", "true")
    expect(
      screen.queryByRole("tab", { name: en.CoworkTeam.adminTabMembers })
    ).not.toBeInTheDocument()
  })

  it("组标签里挂的是组列表，按组长视角读 groups", async () => {
    renderPage({ ...STATUS, leaderOf: [{ id: 1, name: "预发测试组" }] })
    expect(
      await screen.findByText(en.CoworkTeam.adminGroupsEmpty)
    ).toBeInTheDocument()
    const ops = env.call.mock.calls
      .filter(([command]) => command === "cowork_admin")
      .map(([, args]) => (args as { op: string }).op)
    expect(ops).toEqual(["groups"])
  })
})
