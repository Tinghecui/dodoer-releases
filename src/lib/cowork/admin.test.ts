import { renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const env = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: env.call }),
}))

import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import {
  ADMIN_LONG_TIMEOUT_MS,
  COWORK_ADMIN_COMMAND,
  adminCcr,
  adminCcrDisable,
  adminCcrEnable,
  adminCcrBindMine,
  adminCcrInstall,
  adminCcrRelogin,
  adminCcrUnbind,
  adminGroupCreate,
  adminGroupDelete,
  adminGroupLeaderSet,
  adminGroupMemberAdd,
  adminGroupMemberRemove,
  adminGroupRename,
  adminGroups,
  adminUserAdd,
  adminUserDisable,
  adminUserEnable,
  adminUserResetPassword,
  adminUsers,
  adminAgents,
  adminAgentsInstall,
  callCoworkAdmin,
  canManageTeam,
  normalizeAdminAgents,
  normalizeAdminCcr,
  normalizeAdminGroup,
  normalizeAdminUsers,
  resetTeamAdminAccessForTests,
  useTeamAdminAccess,
} from "./admin"
import { CoworkTeamError, normalizeTeamStatus } from "./team"

// 账户都是编的：alice（爱丽丝）、bob（鲍勃），组「预发测试组」编号 7。
const GROUP = {
  id: 7,
  name: "预发测试组",
  members: [
    { name: "alice", label: "爱丽丝", role: "leader", disabled: false },
    { name: "bob", label: "鲍勃", role: "member", disabled: true },
  ],
}

const GROUP_READ = {
  id: "7",
  name: "预发测试组",
  members: [
    {
      name: "alice",
      label: "爱丽丝",
      role: "leader",
      disabled: false,
      pending: false,
    },
    {
      name: "bob",
      label: "鲍勃",
      role: "member",
      disabled: true,
      pending: false,
    },
  ],
}

const CCR = {
  installed: true,
  version: "1.2.3",
  loggedIn: false,
  enabled: true,
}

beforeEach(() => {
  env.call.mockReset()
  resetTeamAdminAccessForTests()
  useCoworkTeamStore.getState().reset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 最近一次调用：[命令, 参数, 选项]。 */
function lastCall(): [string, Record<string, unknown>, unknown] {
  const calls = env.call.mock.calls
  return calls[calls.length - 1] as [string, Record<string, unknown>, unknown]
}

describe("每个 op 发出的参数和读回来的结果", () => {
  it("users", async () => {
    env.call.mockResolvedValue({
      users: [
        {
          name: "alice",
          label: "爱丽丝",
          disabled: false,
          admin: true,
          groups: [{ id: 7, name: "预发测试组", role: "leader" }],
          extra: "忽略",
        },
        { name: "bob" },
        { label: "没有登录名的丢掉" },
      ],
    })
    expect(await adminUsers()).toEqual([
      {
        name: "alice",
        label: "爱丽丝",
        disabled: false,
        admin: true,
        groups: [{ id: "7", name: "预发测试组", role: "leader" }],
      },
      { name: "bob", label: "bob", disabled: false, admin: false, groups: [] },
    ])
    const [command, args, options] = lastCall()
    expect(command).toBe(COWORK_ADMIN_COMMAND)
    expect(args).toEqual({ op: "users" })
    expect(options).toEqual({ timeoutMs: undefined })
  })

  it("user_add 用长超时，只回一次初始密码", async () => {
    env.call.mockResolvedValue({
      name: "carol",
      label: "卡萝",
      initialPassword: "fake-pass-1",
    })
    expect(await adminUserAdd("carol", "卡萝")).toEqual({
      name: "carol",
      label: "卡萝",
      initialPassword: "fake-pass-1",
    })
    expect(lastCall()).toEqual([
      COWORK_ADMIN_COMMAND,
      { op: "user_add", name: "carol", label: "卡萝" },
      { timeoutMs: 180_000 },
    ])
    expect(ADMIN_LONG_TIMEOUT_MS).toBe(180_000)
  })

  it("user_disable / user_enable", async () => {
    env.call.mockResolvedValue({ name: "bob", disabled: true })
    expect(await adminUserDisable("bob")).toEqual({
      name: "bob",
      disabled: true,
    })
    expect(lastCall()[1]).toEqual({ op: "user_disable", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })

    env.call.mockResolvedValue({ name: "bob" })
    expect(await adminUserEnable("bob")).toEqual({
      name: "bob",
      disabled: false,
    })
    expect(lastCall()[1]).toEqual({ op: "user_enable", name: "bob" })
  })

  it("user_reset_password", async () => {
    env.call.mockResolvedValue({ name: "bob", initialPassword: "fake-pass-2" })
    expect(await adminUserResetPassword("bob")).toEqual({
      name: "bob",
      initialPassword: "fake-pass-2",
    })
    expect(lastCall()[1]).toEqual({ op: "user_reset_password", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })
  })

  it("ccr 和三个操作；只有安装用长超时", async () => {
    env.call.mockResolvedValue(CCR)
    const read = {
      installed: true,
      version: "1.2.3",
      loggedIn: false,
      enabled: true,
      installing: false,
      binding: null,
      bindable: false,
      latest: null,
      latestKnown: false,
      latestError: false,
    }
    expect(await adminCcr("bob")).toEqual(read)
    expect(lastCall()[1]).toEqual({ op: "ccr", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })

    expect(await adminCcrInstall("bob")).toEqual(read)
    expect(lastCall()[1]).toEqual({ op: "ccr_install", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: 180_000 })

    expect(await adminCcrEnable("bob")).toEqual(read)
    expect(lastCall()[1]).toEqual({ op: "ccr_enable", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })

    expect(await adminCcrDisable("bob")).toEqual(read)
    expect(lastCall()[1]).toEqual({ op: "ccr_disable", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })
  })

  it("用我的 ccr、收回、重新写入登录：都用长超时，返回值照 ccr 读（#2071）", async () => {
    env.call.mockResolvedValue({
      ...CCR,
      loggedIn: true,
      binding: { by: "admin", email: "boss@example.test", admin: "alice" },
      bindable: true,
    })
    const read = {
      installed: true,
      version: "1.2.3",
      loggedIn: true,
      enabled: true,
      installing: false,
      binding: { by: "admin", email: "boss@example.test", admin: "alice" },
      bindable: true,
      latest: null,
      latestKnown: false,
      latestError: false,
    }
    expect(await adminCcrBindMine("bob")).toEqual(read)
    expect(lastCall()[0]).toBe(COWORK_ADMIN_COMMAND)
    expect(lastCall()[1]).toEqual({ op: "ccr_bind_mine", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })

    expect(await adminCcrRelogin("bob")).toEqual(read)
    expect(lastCall()[1]).toEqual({ op: "ccr_relogin", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })

    env.call.mockResolvedValue({ ...CCR, binding: null, bindable: true })
    expect(await adminCcrUnbind("bob")).toEqual({
      ...read,
      loggedIn: false,
      binding: null,
    })
    expect(lastCall()[1]).toEqual({ op: "ccr_unbind", name: "bob" })
    expect(lastCall()[2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })
  })

  it("groups", async () => {
    env.call.mockResolvedValue({ groups: [GROUP, { name: "没有编号的丢掉" }] })
    expect(await adminGroups()).toEqual([GROUP_READ])
    expect(lastCall()[1]).toEqual({ op: "groups" })
  })

  it("组的各个操作：组号发成 JSON 数字，读回来的组号是文字", async () => {
    env.call.mockResolvedValue(GROUP)

    expect(await adminGroupCreate("预发测试组")).toEqual(GROUP_READ)
    expect(lastCall()[1]).toEqual({ op: "group_create", name: "预发测试组" })

    expect(await adminGroupRename("7", "新名字")).toEqual(GROUP_READ)
    expect(lastCall()[1]).toEqual({
      op: "group_rename",
      id: 7,
      name: "新名字",
    })

    expect(await adminGroupMemberAdd("7", "bob")).toEqual(GROUP_READ)
    expect(lastCall()[1]).toEqual({
      op: "group_member_add",
      id: 7,
      name: "bob",
    })

    expect(await adminGroupMemberRemove("7", "bob")).toEqual(GROUP_READ)
    expect(lastCall()[1]).toEqual({
      op: "group_member_remove",
      id: 7,
      name: "bob",
    })

    expect(await adminGroupLeaderSet("7", "bob", true)).toEqual(GROUP_READ)
    expect(lastCall()[1]).toEqual({
      op: "group_leader_set",
      id: 7,
      name: "bob",
      leader: true,
    })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })

    env.call.mockResolvedValue({ ok: true })
    await adminGroupDelete("7")
    expect(lastCall()[1]).toEqual({ op: "group_delete", id: 7 })
  })

  it("坏组号不发请求", async () => {
    await expect(adminGroupDelete("abc")).rejects.toMatchObject({
      code: "invalid",
    })
    expect(env.call).not.toHaveBeenCalled()
  })
})

describe("宽容地读", () => {
  it("缺字段当空，不认识的 role 当普通成员", () => {
    expect(normalizeAdminUsers(null)).toEqual([])
    expect(normalizeAdminCcr("乱的")).toEqual({
      installed: false,
      version: null,
      loggedIn: false,
      enabled: false,
      installing: false,
      binding: null,
      bindable: false,
      latest: null,
      latestKnown: false,
      latestError: false,
    })
    expect(
      normalizeAdminGroup({ id: 3, members: [{ name: "bob", role: "boss" }] })
    ).toEqual({
      id: "3",
      name: "3",
      members: [
        {
          name: "bob",
          label: "bob",
          role: "member",
          disabled: false,
          pending: false,
        },
      ],
    })
  })

  it("ccr 的 installing：只有 === true 才算还在安装", () => {
    expect(
      normalizeAdminCcr({ installed: false, installing: true }).installing
    ).toBe(true)
    expect(normalizeAdminCcr({ installing: "true" }).installing).toBe(false)
  })

  it("ccr 的绑定：认 self / admin 两种，别的都读成没绑（#2071）", () => {
    expect(
      normalizeAdminCcr({
        binding: { by: "self", email: "bob@example.test", admin: null },
        bindable: true,
      })
    ).toMatchObject({
      binding: { by: "self", email: "bob@example.test", admin: null },
      bindable: true,
    })
    expect(
      normalizeAdminCcr({
        binding: { by: "admin", email: "boss@example.test", admin: "alice" },
      }).binding
    ).toEqual({ by: "admin", email: "boss@example.test", admin: "alice" })
    // 缺字段、类型不对：没绑、不能绑
    expect(normalizeAdminCcr({})).toMatchObject({
      binding: null,
      bindable: false,
    })
    expect(
      normalizeAdminCcr({ binding: "admin", bindable: "true" })
    ).toMatchObject({ binding: null, bindable: false })
    expect(
      normalizeAdminCcr({ binding: { by: "boss", email: "x@example.test" } })
        .binding
    ).toBeNull()
    expect(normalizeAdminCcr({ binding: [] }).binding).toBeNull()
    // email、admin 类型不对时当空
    expect(
      normalizeAdminCcr({ binding: { by: "admin", email: 1, admin: {} } })
        .binding
    ).toEqual({ by: "admin", email: "", admin: null })
  })

  it("只有 === true 才算真", () => {
    expect(
      normalizeAdminUsers({
        users: [{ name: "bob", disabled: "true", admin: 1 }],
      })
    ).toEqual([
      { name: "bob", label: "bob", disabled: false, admin: false, groups: [] },
    ])
  })
})

describe("错误", () => {
  it("服务端的错误码和中文说明原样透传", async () => {
    env.call.mockRejectedValue({
      error: { code: "exists", message: "登录名已经有人用了" },
    })
    const err = await adminUserAdd("bob", "鲍勃").catch((e) => e)
    expect(err).toBeInstanceOf(CoworkTeamError)
    expect(err).toMatchObject({ code: "exists", message: "登录名已经有人用了" })
  })

  it("forbidden 也透传", async () => {
    env.call.mockRejectedValue({
      error: { code: "forbidden", message: "没有权限" },
    })
    await expect(adminUsers()).rejects.toMatchObject({ code: "forbidden" })
  })

  it("signedOut 抛 signed_out，不去动团队 store", async () => {
    useCoworkTeamStore.getState().setStatus(
      normalizeTeamStatus({
        applicable: true,
        enabled: true,
        me: { name: "alice" },
      })
    )
    env.call.mockResolvedValue({ signedOut: true })
    await expect(callCoworkAdmin("users")).rejects.toMatchObject({
      code: "signed_out",
    })
    expect(useCoworkTeamStore.getState().available).toBe(true)
  })
})

describe("谁能进团队管理", () => {
  const base = {
    applicable: true,
    enabled: true,
    me: { name: "alice", label: "爱丽丝" },
    leaderOf: [],
  }

  it("兼管理员的员工能进，分享总开关关着也能进", () => {
    expect(canManageTeam(normalizeTeamStatus({ ...base, admin: true }))).toBe(
      true
    )
    expect(
      canManageTeam(
        normalizeTeamStatus({ ...base, enabled: false, admin: true })
      )
    ).toBe(true)
  })

  it("组长能进", () => {
    expect(
      canManageTeam(
        normalizeTeamStatus({ ...base, leaderOf: [{ id: 1, name: "组" }] })
      )
    ).toBe(true)
  })

  it("普通员工、个人模式、没有状态都不能进", () => {
    expect(canManageTeam(normalizeTeamStatus(base))).toBe(false)
    expect(
      canManageTeam(
        normalizeTeamStatus({ ...base, applicable: false, admin: true })
      )
    ).toBe(false)
    expect(canManageTeam(null)).toBe(false)
  })

  it("设置窗口自己探一次 status，几处一起用只调一次", async () => {
    env.call.mockResolvedValue({ ...base, admin: true })
    const first = renderHook(() => useTeamAdminAccess())
    const second = renderHook(() => useTeamAdminAccess())
    expect(first.result.current).toBeUndefined()
    await waitFor(() => expect(first.result.current?.admin).toBe(true))
    await waitFor(() => expect(second.result.current?.admin).toBe(true))
    expect(env.call).toHaveBeenCalledTimes(1)
    expect(env.call).toHaveBeenCalledWith("cowork_team", { op: "status" })
  })

  it("带上 status 的 capabilities；老控制面没有这个字段时是空的", async () => {
    env.call.mockResolvedValue({
      ...base,
      admin: true,
      capabilities: ["ai_accounts", "admin_agents"],
    })
    const withCaps = renderHook(() => useTeamAdminAccess())
    await waitFor(() =>
      expect(withCaps.result.current?.capabilities).toEqual([
        "ai_accounts",
        "admin_agents",
      ])
    )

    resetTeamAdminAccessForTests()
    env.call.mockResolvedValue({ ...base, admin: true })
    const old = renderHook(() => useTeamAdminAccess())
    await waitFor(() => expect(old.result.current?.capabilities).toEqual([]))
  })

  it("status 调不通、signedOut、普通员工：给 null", async () => {
    env.call.mockRejectedValue(new Error("网络断了"))
    const failed = renderHook(() => useTeamAdminAccess())
    await waitFor(() => expect(failed.result.current).toBeNull())

    resetTeamAdminAccessForTests()
    env.call.mockResolvedValue({ signedOut: true })
    const signedOut = renderHook(() => useTeamAdminAccess())
    await waitFor(() => expect(signedOut.result.current).toBeNull())

    resetTeamAdminAccessForTests()
    env.call.mockResolvedValue(base)
    const member = renderHook(() => useTeamAdminAccess())
    await waitFor(() => expect(member.result.current).toBeNull())
  })
})

describe("组成员的待接受（#2591）", () => {
  it("控制面标了 pending 的成员读成待接受，没标的不是", () => {
    expect(
      normalizeAdminGroup({
        id: 7,
        name: "研发组",
        members: [
          { name: "alice", label: "爱丽丝", role: "leader", disabled: false },
          {
            name: "bob",
            label: "鲍勃",
            role: "member",
            disabled: false,
            pending: true,
          },
          { name: "nina", label: "妮娜", role: "member", pending: "yes" },
        ],
      }).members.map((m) => [m.name, m.pending])
    ).toEqual([
      ["alice", false],
      ["bob", true],
      ["nina", false],
    ])
  })
})

describe("全机的智能体（抢先版 7b）", () => {
  const AGENTS = {
    clis: [
      { cli: "claude", version: "2.1.289", latest: "2.1.300" },
      { cli: "codex", version: null, latest: null },
      { version: "1.0.0" },
    ],
    adapters: [
      { cli: "claude-agent-acp", version: "0.106.0", pinned: "0.107.0" },
    ],
    install: {
      state: "failed",
      by: "alice",
      startedAt: "2026-12-16T01:00:00Z",
      summary: "没装上：npm 装不上",
      error: "npm 装不上",
      log: ["不该读进来"],
    },
  }

  it("agents：只有要查最新版时才带 latest，并用长超时", async () => {
    env.call.mockResolvedValue(AGENTS)
    const read = await adminAgents()
    expect(lastCall()[1]).toEqual({ op: "agents" })
    expect(lastCall()[2]).toEqual({ timeoutMs: undefined })
    expect(read).toEqual({
      clis: [
        { cli: "claude", version: "2.1.289", latest: "2.1.300" },
        { cli: "codex", version: null, latest: null },
      ],
      adapters: [
        { cli: "claude-agent-acp", version: "0.106.0", pinned: "0.107.0" },
      ],
      install: {
        state: "failed",
        by: "alice",
        startedAt: "2026-12-16T01:00:00Z",
        summary: "没装上：npm 装不上",
        error: "npm 装不上",
      },
    })

    await adminAgents(true)
    expect(lastCall()[1]).toEqual({ op: "agents", latest: true })
    expect(lastCall()[2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })
  })

  it("agents_install：发 packages，读回 install", async () => {
    env.call.mockResolvedValue({
      install: {
        state: "running",
        by: "alice",
        startedAt: "2026-12-16T01:00:00Z",
        summary: "正在装 claude@2.1.300",
      },
    })
    expect(await adminAgentsInstall({ claude: "2.1.300" })).toEqual({
      state: "running",
      by: "alice",
      startedAt: "2026-12-16T01:00:00Z",
      summary: "正在装 claude@2.1.300",
      error: null,
    })
    expect(lastCall()[1]).toEqual({
      op: "agents_install",
      packages: { claude: "2.1.300" },
    })
    expect(lastCall()[2]).toEqual({ timeoutMs: ADMIN_LONG_TIMEOUT_MS })
  })

  it("宽容地读：没有安装记录、缺字段", () => {
    expect(normalizeAdminAgents({ install: null })).toEqual({
      clis: [],
      adapters: [],
      install: null,
    })
    expect(normalizeAdminAgents(null).install).toBeNull()
  })
})
