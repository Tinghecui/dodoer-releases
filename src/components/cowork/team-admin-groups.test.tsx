import { fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))

import { COWORK_ADMIN_COMMAND } from "@/lib/cowork/admin"
import { TeamAdminGroups } from "./team-admin-groups"

// 账户、组、门户地址全是编的。
const T = en.CoworkTeam
const PORTAL = "https://portal.example.test/"
const USERS = [
  { name: "alice", label: "爱丽丝", disabled: false, admin: true, groups: [] },
  { name: "bob", label: "鲍勃", disabled: false, admin: false, groups: [] },
  { name: "carol", label: "卡萝", disabled: true, admin: false, groups: [] },
  { name: "dave", label: "大卫", disabled: false, admin: false, groups: [] },
]
const GROUP = {
  id: 1,
  name: "预发测试组",
  members: [
    { name: "alice", label: "爱丽丝", role: "leader", disabled: false },
    { name: "carol", label: "卡萝", role: "member", disabled: true },
  ],
}

type Handler = (args: Record<string, unknown>) => unknown

/** 按 op 回数据；`groups` 默认回上面一个组，`users` 回上面四个人。 */
function route(handlers: Record<string, Handler> = {}) {
  env.call.mockImplementation(
    async (command: string, args: Record<string, unknown>) => {
      expect(command).toBe(COWORK_ADMIN_COMMAND)
      const op = String(args.op)
      const fallback: Record<string, Handler> = {
        groups: () => ({ groups: [GROUP] }),
        users: () => ({ users: USERS }),
      }
      const handler = handlers[op] ?? fallback[op]
      if (!handler) throw new Error(`没料到的 op ${op}`)
      const out = handler(args)
      if (out instanceof Error) throw out
      return out
    }
  )
}

function failWith(code: string, message = "") {
  return Object.assign(new Error(message), { error: { code, message } })
}

function calls(op: string) {
  return env.call.mock.calls.filter(
    ([, args]) => (args as Record<string, unknown>).op === op
  )
}

function renderGroups(admin: boolean, portalUrl: string | null = PORTAL) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeamAdminGroups admin={admin} portalUrl={portalUrl} />
    </NextIntlClientProvider>
  )
}

async function groupCard(name = "预发测试组") {
  return (await screen.findByText(name)).closest(
    "[data-admin-group]"
  ) as HTMLElement
}

function memberRow(card: HTMLElement, name: string) {
  return within(card)
    .getByText(name)
    .closest("[data-admin-group-member]") as HTMLElement
}

beforeEach(() => {
  env.call.mockReset()
})

/** 弹出的确认框：先核对标题和说明，再点确认或取消。 */
async function answerConfirm(
  title: string,
  body: string,
  button: string = T.adminConfirm
) {
  const dialog = await screen.findByRole("alertdialog")
  expect(within(dialog).getByText(title)).toBeInTheDocument()
  expect(within(dialog).getByText(body)).toBeInTheDocument()
  fireEvent.click(within(dialog).getByRole("button", { name: button }))
  await vi.waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  )
}

function fill(template: string, values: Record<string, string>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")
}

describe("管理员看组（#1882 完成标准 6）", () => {
  it("列出组和成员：显示名、组长、已停用", async () => {
    route()
    renderGroups(true)
    const card = await groupCard()
    const alice = memberRow(card, "爱丽丝")
    expect(within(alice).getByText(T.adminGroupLeaderBadge)).toBeInTheDocument()
    const carol = memberRow(card, "卡萝")
    expect(within(carol).getByText(T.adminStatusDisabled)).toBeInTheDocument()
    expect(calls("groups")).toHaveLength(1)
    // 默认超时
    expect(calls("groups")[0][2]).toEqual({ timeoutMs: undefined })
  })

  it("建组：调 group_create，用返回的组刷新", async () => {
    route({
      group_create: (args) => ({ id: 2, name: args.name, members: [] }),
    })
    renderGroups(true)
    await groupCard()
    fireEvent.change(screen.getByLabelText(T.adminGroupCreateName), {
      target: { value: " 新组 " },
    })
    fireEvent.click(
      screen.getByRole("button", { name: T.adminGroupCreateSubmit })
    )
    expect(await groupCard("新组")).toBeInTheDocument()
    const [call] = calls("group_create")
    expect(call[1]).toEqual({ op: "group_create", name: "新组" })
    expect(call[2]).toEqual({ timeoutMs: undefined })
  })

  it("改名：组号发成数字，用返回的组刷新", async () => {
    route({
      group_rename: (args) => ({ ...GROUP, name: args.name }),
    })
    renderGroups(true)
    const card = await groupCard()
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupRename })
    )
    fireEvent.change(within(card).getByLabelText(T.adminGroupCreateName), {
      target: { value: "正式组" },
    })
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupRenameSave })
    )
    expect(await groupCard("正式组")).toBeInTheDocument()
    expect(calls("group_rename")[0][1]).toEqual({
      op: "group_rename",
      id: 1,
      name: "正式组",
    })
  })

  it("删组先弹确认：取消不调，确认后组消失", async () => {
    route({ group_delete: () => ({ ok: true }) })
    renderGroups(true)
    let card = await groupCard()
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupDelete })
    )
    let dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: T.adminCancel }))
    expect(calls("group_delete")).toHaveLength(0)

    card = await groupCard()
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupDelete })
    )
    dialog = await screen.findByRole("alertdialog")
    fireEvent.click(
      within(dialog).getByRole("button", { name: T.adminConfirm })
    )
    expect(await screen.findByText(T.adminGroupsEmpty)).toBeInTheDocument()
    expect(calls("group_delete")[0][1]).toEqual({ op: "group_delete", id: 1 })
  })

  it("加人：从 users 里选不在组里的人", async () => {
    route({
      group_member_add: (args) => ({
        ...GROUP,
        members: [
          ...GROUP.members,
          { name: args.name, label: "鲍勃", role: "member", disabled: false },
        ],
      }),
    })
    renderGroups(true)
    const card = await groupCard()
    const select = (await within(card).findByLabelText(
      T.adminGroupAddPick
    )) as HTMLSelectElement
    const options = Array.from(select.options)
      .map((o) => o.value)
      .filter(Boolean)
    expect(options).toEqual(["bob", "dave"])
    fireEvent.change(select, { target: { value: "bob" } })
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupAddSubmit })
    )
    expect(await within(card).findByText("鲍勃")).toBeInTheDocument()
    expect(calls("group_member_add")[0][1]).toEqual({
      op: "group_member_add",
      id: 1,
      name: "bob",
    })
  })

  it("移出、设组长、撤组长", async () => {
    route({
      group_member_remove: () => ({ ...GROUP, members: [GROUP.members[0]] }),
      group_leader_set: (args) => ({
        ...GROUP,
        members: GROUP.members.map((m) =>
          m.name === args.name
            ? { ...m, role: args.leader ? "leader" : "member" }
            : m
        ),
      }),
    })
    renderGroups(true)
    let card = await groupCard()
    fireEvent.click(
      within(memberRow(card, "卡萝")).getByRole("button", {
        name: T.adminGroupLeaderSet,
      })
    )
    await answerConfirm(
      fill(T.adminConfirmGroupLeaderSetTitle, {
        name: "卡萝",
        group: "预发测试组",
      }),
      fill(T.adminConfirmGroupLeaderSetBody, { name: "卡萝" })
    )
    expect(
      await within(memberRow(card, "卡萝")).findByText(T.adminGroupLeaderBadge)
    ).toBeInTheDocument()
    expect(calls("group_leader_set")[0][1]).toEqual({
      op: "group_leader_set",
      id: 1,
      name: "carol",
      leader: true,
    })

    card = await groupCard()
    fireEvent.click(
      within(memberRow(card, "爱丽丝")).getByRole("button", {
        name: T.adminGroupLeaderUnset,
      })
    )
    await answerConfirm(
      fill(T.adminConfirmGroupLeaderUnsetTitle, {
        name: "爱丽丝",
        group: "预发测试组",
      }),
      fill(T.adminConfirmGroupLeaderUnsetBody, { name: "爱丽丝" })
    )
    await within(memberRow(card, "爱丽丝")).findByRole("button", {
      name: T.adminGroupLeaderSet,
    })
    expect(calls("group_leader_set")[1][1]).toMatchObject({
      name: "alice",
      leader: false,
    })

    fireEvent.click(
      within(memberRow(card, "卡萝")).getByRole("button", {
        name: T.adminGroupMemberRemove,
      })
    )
    await answerConfirm(
      fill(T.adminConfirmGroupMemberRemoveTitle, {
        name: "卡萝",
        group: "预发测试组",
      }),
      fill(T.adminConfirmGroupMemberRemoveBody, { name: "卡萝" })
    )
    await screen.findByText("预发测试组")
    await vi.waitFor(() =>
      expect(within(card).queryByText("卡萝")).not.toBeInTheDocument()
    )
    expect(calls("group_member_remove")[0][1]).toEqual({
      op: "group_member_remove",
      id: 1,
      name: "carol",
    })
  })

  it("设组长、撤组长、移出点了先弹确认：取消什么都不调（#1963）", async () => {
    route()
    renderGroups(true)
    const card = await groupCard()
    for (const [row, button, title] of [
      ["卡萝", T.adminGroupLeaderSet, T.adminConfirmGroupLeaderSetTitle],
      ["爱丽丝", T.adminGroupLeaderUnset, T.adminConfirmGroupLeaderUnsetTitle],
      ["卡萝", T.adminGroupMemberRemove, T.adminConfirmGroupMemberRemoveTitle],
    ] as const) {
      fireEvent.click(
        within(memberRow(card, row)).getByRole("button", { name: button })
      )
      const dialog = await screen.findByRole("alertdialog")
      expect(
        within(dialog).getByText(
          fill(title, { name: row, group: "预发测试组" })
        )
      ).toBeInTheDocument()
      fireEvent.click(
        within(dialog).getByRole("button", { name: T.adminCancel })
      )
      await vi.waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      )
    }
    expect(calls("group_leader_set")).toHaveLength(0)
    expect(calls("group_member_remove")).toHaveLength(0)
    expect(within(card).getByText("卡萝")).toBeInTheDocument()
  })

  it("操作出错显示服务端给的 message", async () => {
    route({ group_create: () => failWith("exists", "这个组名已经有了") })
    renderGroups(true)
    await groupCard()
    fireEvent.change(screen.getByLabelText(T.adminGroupCreateName), {
      target: { value: "预发测试组" },
    })
    fireEvent.click(
      screen.getByRole("button", { name: T.adminGroupCreateSubmit })
    )
    expect(await screen.findByText("这个组名已经有了")).toBeInTheDocument()
  })
})

describe("组长看组（#1882 完成标准 6）", () => {
  it("没有建组、改名、删组、设撤组长；不调 users", async () => {
    route()
    renderGroups(false)
    const card = await groupCard()
    expect(
      screen.queryByLabelText(T.adminGroupCreateName)
    ).not.toBeInTheDocument()
    for (const name of [
      T.adminGroupRename,
      T.adminGroupDelete,
      T.adminGroupLeaderSet,
      T.adminGroupLeaderUnset,
    ]) {
      expect(
        within(card).queryByRole("button", { name })
      ).not.toBeInTheDocument()
    }
    expect(calls("users")).toHaveLength(0)
  })

  it("只能移出普通成员：组长那一行没有「移出」", async () => {
    route({
      group_member_remove: () => ({ ...GROUP, members: [GROUP.members[0]] }),
    })
    renderGroups(false)
    const card = await groupCard()
    expect(
      within(memberRow(card, "爱丽丝")).queryByRole("button", {
        name: T.adminGroupMemberRemove,
      })
    ).not.toBeInTheDocument()
    fireEvent.click(
      within(memberRow(card, "卡萝")).getByRole("button", {
        name: T.adminGroupMemberRemove,
      })
    )
    // 组长移出也先确认（#1963）
    await answerConfirm(
      fill(T.adminConfirmGroupMemberRemoveTitle, {
        name: "卡萝",
        group: "预发测试组",
      }),
      fill(T.adminConfirmGroupMemberRemoveBody, { name: "卡萝" })
    )
    await vi.waitFor(() =>
      expect(within(card).queryByText("卡萝")).not.toBeInTheDocument()
    )
    expect(calls("group_member_remove")[0][1]).toEqual({
      op: "group_member_remove",
      id: 1,
      name: "carol",
    })
  })

  it("加人时输入登录名", async () => {
    route({
      group_member_add: (args) => ({
        ...GROUP,
        members: [
          ...GROUP.members,
          { name: args.name, label: "大卫", role: "member", disabled: false },
        ],
      }),
    })
    renderGroups(false)
    const card = await groupCard()
    fireEvent.change(within(card).getByLabelText(T.adminGroupAddName), {
      target: { value: " dave " },
    })
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupAddSubmit })
    )
    expect(await within(card).findByText("大卫")).toBeInTheDocument()
    expect(calls("group_member_add")[0][1]).toEqual({
      op: "group_member_add",
      id: 1,
      name: "dave",
    })
  })

  it("forbidden 显示「你没有这个权限」", async () => {
    route({ group_member_add: () => failWith("forbidden", "原文") })
    renderGroups(false)
    const card = await groupCard()
    fireEvent.change(within(card).getByLabelText(T.adminGroupAddName), {
      target: { value: "bob" },
    })
    fireEvent.click(
      within(card).getByRole("button", { name: T.adminGroupAddSubmit })
    )
    expect(await within(card).findByText(T.adminForbidden)).toBeInTheDocument()
  })
})

describe("登录过期、服务器太老（#1882 完成标准 8）", () => {
  it("signedOut：显示重新登录的提示和门户链接，不白屏", async () => {
    route({ groups: () => ({ signedOut: true }) })
    renderGroups(false)
    expect(await screen.findByText(T.adminSignedOut)).toBeInTheDocument()
    expect(
      screen.getByRole("link", { name: T.adminOpenPortal })
    ).toHaveAttribute("href", PORTAL)
  })

  it("操作时登录过期也提示", async () => {
    route({ group_member_remove: () => ({ signedOut: true }) })
    renderGroups(true)
    const card = await groupCard()
    fireEvent.click(
      within(memberRow(card, "卡萝")).getByRole("button", {
        name: T.adminGroupMemberRemove,
      })
    )
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: T.adminConfirm,
      })
    )
    expect(await within(card).findByText(T.adminSignedOut)).toBeInTheDocument()
  })

  it("老服务器没有 groups（not_implemented）：显示服务器还不支持", async () => {
    route({ groups: () => failWith("not_implemented") })
    renderGroups(false)
    expect(await screen.findByText(T.adminNotImplemented)).toBeInTheDocument()
  })

  it("forbidden 读组：显示「你没有这个权限」", async () => {
    route({ groups: () => failWith("forbidden") })
    renderGroups(true)
    expect(await screen.findByText(T.adminForbidden)).toBeInTheDocument()
  })
})

describe("待接受的成员（#2591）", () => {
  const PENDING_GROUP = {
    id: 1,
    name: "预发测试组",
    members: [
      { name: "alice", label: "爱丽丝", role: "leader", disabled: false },
      {
        name: "bob",
        label: "鲍勃",
        role: "member",
        disabled: false,
        pending: true,
      },
    ],
  }

  it("没接受邀请的人标「待接受」，移出按钮改成撤回邀请", async () => {
    route({
      groups: () => ({ groups: [PENDING_GROUP] }),
      group_member_remove: () => ({
        ...PENDING_GROUP,
        members: [PENDING_GROUP.members[0]],
      }),
    })
    renderGroups(true)
    const card = await groupCard()
    const bob = memberRow(card, "鲍勃")
    expect(within(bob).getByText(T.adminGroupPendingBadge)).toBeInTheDocument()
    expect(
      within(bob).queryByRole("button", { name: T.adminGroupMemberRemove })
    ).not.toBeInTheDocument()
    // 已接受的人不标
    expect(
      within(memberRow(card, "爱丽丝")).queryByText(T.adminGroupPendingBadge)
    ).not.toBeInTheDocument()

    fireEvent.click(
      within(bob).getByRole("button", { name: T.adminGroupInviteWithdraw })
    )
    await answerConfirm(
      fill(T.adminConfirmGroupInviteWithdrawTitle, {
        name: "鲍勃",
        group: "预发测试组",
      }),
      fill(T.adminConfirmGroupInviteWithdrawBody, { name: "鲍勃" })
    )
    await vi.waitFor(() =>
      expect(within(card).queryByText("鲍勃")).not.toBeInTheDocument()
    )
    expect(calls("group_member_remove")[0][1]).toEqual({
      op: "group_member_remove",
      id: 1,
      name: "bob",
    })
  })
})
