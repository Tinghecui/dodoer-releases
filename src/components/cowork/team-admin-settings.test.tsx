import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))

import { resetTeamAdminAccessForTests } from "@/lib/cowork/admin"
import { coworkText } from "@/lib/cowork/i18n"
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

describe("「智能体」标签（抢先版 7b）", () => {
  const AGENTS_TAB = coworkText("en", "adminAgentsTab")
  const adminOps = () =>
    env.call.mock.calls
      .filter(([command]) => command === "cowork_admin")
      .map(([, args]) => (args as { op: string }).op)

  it("兼管理员、控制面有 admin_agents：多一个标签，打开了才调 agents", async () => {
    renderPage({ ...STATUS, admin: true, capabilities: ["admin_agents"] })
    const tab = await screen.findByRole("tab", { name: AGENTS_TAB })
    await waitFor(() => expect(adminOps()).toContain("users"))
    expect(adminOps()).not.toContain("agents")
    await userEvent.setup().click(tab)
    expect(tab).toHaveAttribute("aria-selected", "true")
    await waitFor(() => expect(adminOps()).toContain("agents"))
  })

  it("老控制面（没有这个能力）：没有这个标签", async () => {
    renderPage({ ...STATUS, admin: true, capabilities: ["ai_accounts"] })
    await screen.findByRole("tab", { name: en.CoworkTeam.adminTabMembers })
    expect(screen.queryByRole("tab", { name: AGENTS_TAB })).toBeNull()
  })

  it("只是组长：控制面有这个能力也没有这个标签", async () => {
    renderPage({
      ...STATUS,
      leaderOf: [{ id: 1, name: "预发测试组" }],
      capabilities: ["admin_agents"],
    })
    await screen.findByRole("tab", { name: en.CoworkTeam.adminTabGroups })
    expect(screen.queryByRole("tab", { name: AGENTS_TAB })).toBeNull()
    await screen.findByText(en.CoworkTeam.adminGroupsEmpty)
    expect(adminOps()).toEqual(["groups"])
  })
})

describe("标题旁的「会影响别人」画真的同事和人数", () => {
  const PHRASE = en.SettingsShell.scopeMark.others
  /** 按 op 回话，别的都是 status */
  function answer(status: unknown, ops: Record<string, unknown>) {
    env.call.mockReset()
    env.call.mockImplementation(async (command: string, args?: unknown) => {
      if (command !== "cowork_admin") return status
      return ops[(args as { op: string }).op] ?? {}
    })
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TeamAdminSettings />
      </NextIntlClientProvider>
    )
  }
  const circles = () =>
    [
      ...screen
        .getByRole("button", { name: PHRASE })
        .querySelectorAll(".rounded-full"),
    ].map((circle) => circle.textContent)

  it("兼管理员：全部在用的账户，不算自己和停用的", async () => {
    answer(
      { ...STATUS, admin: true },
      {
        users: {
          users: [
            { name: "alice", label: "爱丽丝", disabled: false },
            { name: "bob", label: "鲍勃", disabled: false },
            { name: "carol", label: "", disabled: false },
            { name: "dave", label: "戴夫", disabled: true },
            { name: "erin", label: "艾琳", disabled: false },
            { name: "frank", label: "弗兰克", disabled: false },
          ],
        },
      }
    )
    await waitFor(() => expect(circles()).toEqual(["鲍", "C", "+2"]))
  })

  it("兼管理员切到「组」：还是全部账户，不换成组里的人", async () => {
    answer(
      { ...STATUS, admin: true },
      {
        users: {
          users: [
            { name: "alice", label: "爱丽丝", disabled: false },
            { name: "bob", label: "鲍勃", disabled: false },
            { name: "carol", label: "卡萝", disabled: false },
            { name: "erin", label: "艾琳", disabled: false },
          ],
        },
        groups: {
          groups: [
            {
              id: 1,
              name: "预发测试组",
              members: [{ name: "erin", label: "艾琳", role: "member" }],
            },
          ],
        },
      }
    )
    await waitFor(() => expect(circles()).toEqual(["鲍", "卡", "+1"]))
    await userEvent
      .setup()
      .click(screen.getByRole("tab", { name: en.CoworkTeam.adminTabGroups }))
    // 组的名单已经读到、画出来了
    await screen.findByText("预发测试组")
    expect(circles()).toEqual(["鲍", "卡", "+1"])
  })

  it("组长：自己几个组里的人，在两个组里的只算一次", async () => {
    const member = (name: string, label: string) => ({
      name,
      label,
      role: "member",
    })
    answer(
      { ...STATUS, leaderOf: [{ id: 1, name: "预发测试组" }] },
      {
        groups: {
          groups: [
            {
              id: 1,
              name: "预发测试组",
              members: [
                { ...member("alice", "爱丽丝"), role: "leader" },
                member("bob", "鲍勃"),
                member("carol", "卡萝"),
              ],
            },
            {
              id: 2,
              name: "回归组",
              members: [member("bob", "鲍勃"), member("erin", "艾琳")],
            },
          ],
        },
      }
    )
    await waitFor(() => expect(circles()).toEqual(["鲍", "卡", "+1"]))
  })

  it("名单没读到：两个没有字的圆，不写人数", async () => {
    renderPage({ ...STATUS, admin: true })
    await screen.findByText(en.CoworkTeam.adminTitle)
    expect(circles()).toEqual(["", ""])
  })
})
