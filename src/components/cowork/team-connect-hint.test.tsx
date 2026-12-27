// #2172：远程窗口（桌面版连 CoTeam 服务器的窗口）里的团队功能入口和「从门户
// 重新连一次」的提示。传输层用真的 RemoteDesktopTransport / TauriTransport，
// 只把 Tauri 的调用 mock 掉。
//
// 前提：远程窗口的请求由 Rust 代发，不带 cookie。所以远程窗口里服务器回
// `{ signedOut: true }` 就说明这个连接用的不是设备凭据（设备凭据要么认出人、
// 要么回 401）。以后 Rust 客户端带上 cookie 了，这个判断和这些测试要跟着改。

import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"

const env = vi.hoisted(() => ({
  transport: null as unknown,
  desktop: false,
  remoteId: null as number | null,
  invoke: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => env.transport,
  isDesktop: () => env.desktop,
  getActiveRemoteConnectionId: () => env.remoteId,
}))
vi.mock("@tauri-apps/api/core", () => ({ invoke: env.invoke }))
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn() }))
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }))
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }))
vi.mock("@/lib/telemetry", () => ({
  reportError: vi.fn(),
  beginApiCall: () => ({ headers: {}, end: () => {} }),
}))

// 会话顶栏里和分享按钮无关的部分换成空的（同 conversation-detail-header.test）。
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    closeTab: vi.fn(),
    openNewConversationTab: vi.fn(),
  }),
}))
vi.mock("@/stores/conversation-runtime-store", () => ({
  getRuntimeSession: () => null,
}))
vi.mock("@/components/conversations/session-details-dialog", () => ({
  SessionDetailsDialog: () => null,
}))
vi.mock("@/components/conversations/conversation-mindmap-trail", () => ({
  ConversationMindMapTrail: () => null,
}))
vi.mock("@/components/chat/conversation-context-bar", () => ({
  ConversationHeaderFolderPicker: () => null,
}))

import { ConversationDetailHeader } from "@/components/conversations/conversation-detail-header"
import {
  normalizeTeamStatus,
  probeCoworkTeam,
  refreshCoworkTeamSummary,
  resetCoworkTeamForTests,
} from "@/lib/cowork/team"
import { RemoteDesktopTransport } from "@/lib/transport/remote-desktop-transport"
import { TauriTransport } from "@/lib/transport/tauri-transport"
import { useCoworkTeamStore } from "@/stores/cowork-team-store"
import { TeamConnectHint, teamConnectHintKey } from "./team-connect-hint"
import { TeamInbox } from "./team-inbox"
import { TeamScopeSwitch } from "./team-scope-switch"

const REMOTE_ID = 7

const STATUS = {
  applicable: true,
  enabled: true,
  me: { name: "member-a", label: "甲" },
  leaderOf: [],
  portalUrl: "https://portal.example.com",
}

const SUMMARY = {
  sharedNew: 1,
  commentUnread: { total: 0, sessions: [] },
  groupNotices: [],
}

/** 远程窗口：Rust 的 `remote_http_call` 按 op 回答。 */
function useRemoteWindow(byOp: Record<string, unknown>) {
  env.desktop = true
  env.remoteId = REMOTE_ID
  env.transport = new RemoteDesktopTransport({
    id: REMOTE_ID,
    name: "CoTeam",
    baseUrl: "https://team.example.com",
    token: "test-token",
    windowInstanceId: "rw-test",
  })
  env.invoke.mockImplementation(
    async (command: string, payload: Record<string, unknown>) => {
      if (command !== "remote_http_call") return undefined
      expect(payload.connectionId).toBe(REMOTE_ID)
      expect(payload.command).toBe("cowork_team")
      const op = String((payload.args as { op: unknown }).op)
      if (!(op in byOp)) throw { code: "invalid", message: "no op" }
      return byOp[op]
    }
  )
}

/** 本机桌面窗口：没有叫 cowork_team 的 Tauri 命令。 */
function useLocalWindow() {
  env.desktop = true
  env.remoteId = null
  env.transport = new TauriTransport()
  env.invoke.mockImplementation(async (command: string) => {
    if (command === "cowork_team") throw "Command cowork_team not found"
    return undefined
  })
}

/** 网页版：同源 POST，门户登录过期时回 signedOut。 */
function useWeb(reply: unknown) {
  env.desktop = false
  env.remoteId = null
  env.transport = { call: vi.fn(async () => reply) }
}

function withIntl(ui: ReactElement, locale: "en" | "zh-CN" = "en") {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? enMessages : zhMessages}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

/** 侧栏范围切换那一块，加上会话顶栏和收件箱。 */
function Workspace() {
  return (
    <>
      <TeamConnectHint />
      <TeamScopeSwitch scope="mine" onChange={() => {}} />
      <TeamInbox />
      <ConversationDetailHeader
        tabId="tab-a"
        conversationId={12}
        runtimeConversationId={null}
        folderId={1}
        folderPath="/a"
        title="conv-a"
        status="in_progress"
      />
    </>
  )
}

async function probe() {
  await act(async () => {
    await probeCoworkTeam()
  })
}

const hint = () => document.querySelector("[data-team-connect-hint]")

beforeEach(() => {
  env.invoke.mockReset()
  resetCoworkTeamForTests()
  window.localStorage.clear()
  vi.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  resetCoworkTeamForTests()
  vi.restoreAllMocks()
})

describe("远程窗口回 signedOut：提示从门户重新连一次", () => {
  it("显示提示（中英文都有），入口不画", async () => {
    useRemoteWindow({ status: { signedOut: true } })
    const { unmount } = render(withIntl(<Workspace />))
    await probe()
    expect(hint()).not.toBeNull()
    expect(hint()!.textContent).toContain("Open in desktop app")
    // 切换还在（「我的 / 工作中」不靠团队功能），团队的两档不画。
    expect(document.querySelector('[data-team-scope="shared"]')).toBeNull()
    expect(document.querySelector('[data-team-scope="team"]')).toBeNull()
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull()
    unmount()

    render(withIntl(<TeamConnectHint />, "zh-CN"))
    expect(hint()!.textContent).toContain("在桌面 app 里打开")
  })

  it("关掉以后这台设备上不再显示，重新打开窗口也不显示", async () => {
    useRemoteWindow({ status: { signedOut: true } })
    const { unmount } = render(withIntl(<TeamConnectHint />))
    await probe()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(hint()).toBeNull()
    expect(window.localStorage.getItem(teamConnectHintKey(REMOTE_ID))).toBe("1")
    unmount()

    render(withIntl(<TeamConnectHint />))
    await probe()
    expect(hint()).toBeNull()
  })

  // #2358：重开窗口时 store 是新的；探测收到 signedOut 时 callCoworkTeam 先不带
  // 原因收起入口（probed 为真、probeFailure 还是 null），随后探测才写入
  // signed_out。中间那一下不能当成「不再是没登录」把关掉的记录清掉。
  it("重开窗口探测途中的过渡状态不清掉关掉的记录", () => {
    env.desktop = true
    env.remoteId = REMOTE_ID
    window.localStorage.setItem(teamConnectHintKey(REMOTE_ID), "1")
    render(withIntl(<TeamConnectHint />))
    act(() => {
      useCoworkTeamStore.getState().markUnavailable()
    })
    expect(window.localStorage.getItem(teamConnectHintKey(REMOTE_ID))).toBe("1")
    act(() => {
      useCoworkTeamStore.getState().markUnavailable({ reason: "signed_out" })
    })
    expect(window.localStorage.getItem(teamConnectHintKey(REMOTE_ID))).toBe("1")
    expect(hint()).toBeNull()

    act(() => {
      useCoworkTeamStore.getState().setStatus(normalizeTeamStatus(STATUS))
    })
    expect(
      window.localStorage.getItem(teamConnectHintKey(REMOTE_ID))
    ).toBeNull()
  })

  it("关掉以后重开窗口（store 是新的）再探测，仍不显示", async () => {
    useRemoteWindow({ status: { signedOut: true } })
    const { unmount } = render(withIntl(<TeamConnectHint />))
    await probe()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    unmount()

    resetCoworkTeamForTests()
    render(withIntl(<TeamConnectHint />))
    await probe()
    expect(window.localStorage.getItem(teamConnectHintKey(REMOTE_ID))).toBe("1")
    expect(hint()).toBeNull()
  })

  it("关掉以后探测结果变了，再回 signedOut 时重新显示", async () => {
    useRemoteWindow({ status: { signedOut: true } })
    render(withIntl(<TeamConnectHint />))
    await probe()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(hint()).toBeNull()

    useRemoteWindow({ status: STATUS })
    await probe()
    expect(hint()).toBeNull()
    expect(
      window.localStorage.getItem(teamConnectHintKey(REMOTE_ID))
    ).toBeNull()

    useRemoteWindow({ status: { signedOut: true } })
    await probe()
    expect(hint()).not.toBeNull()
  })

  it("别的原因不可用（调用失败、开关关着）不显示提示", async () => {
    useRemoteWindow({ status: { ...STATUS, enabled: false } })
    render(withIntl(<TeamConnectHint />))
    await probe()
    expect(hint()).toBeNull()
    useRemoteWindow({})
    await probe()
    expect(hint()).toBeNull()
  })
})

describe("网页版回 signedOut：保持原样，不提示", () => {
  it("不显示提示，入口也不画", async () => {
    useWeb({ signedOut: true })
    render(withIntl(<Workspace />))
    await probe()
    expect(useCoworkTeamStore.getState().probeFailure).toEqual({
      reason: "signed_out",
    })
    expect(hint()).toBeNull()
    // 切换还在（「我的 / 工作中」不靠团队功能），团队的两档不画。
    expect(document.querySelector('[data-team-scope="shared"]')).toBeNull()
    expect(document.querySelector('[data-team-scope="team"]')).toBeNull()
  })
})

describe("远程窗口探测正常：三处入口和网页版一样出现", () => {
  it("分享按钮、「分享给我的」、团队收件箱都出现，不显示提示", async () => {
    useRemoteWindow({ status: STATUS, summary: SUMMARY })
    render(withIntl(<Workspace />))
    await probe()
    await act(async () => {
      await refreshCoworkTeamSummary()
    })
    expect(useCoworkTeamStore.getState().available).toBe(true)
    expect(hint()).toBeNull()
    expect(document.querySelector('[data-team-scope="shared"]')).not.toBeNull()
    expect(screen.getByRole("button", { name: "Share" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^Inbox/ })).toBeInTheDocument()
    // 请求确实走的是 Rust 代发。
    expect(env.invoke).toHaveBeenCalledWith(
      "remote_http_call",
      expect.objectContaining({ command: "cowork_team" })
    )
  })
})

describe("本机窗口：照旧不显示", () => {
  it("调用失败，入口不画，也不显示提示", async () => {
    useLocalWindow()
    render(withIntl(<Workspace />))
    await probe()
    expect(useCoworkTeamStore.getState().probeFailure).toEqual({
      reason: "call_failed",
      code: "unknown",
    })
    expect(hint()).toBeNull()
    // 切换还在（「我的 / 工作中」不靠团队功能），团队的两档不画。
    expect(document.querySelector('[data-team-scope="shared"]')).toBeNull()
    expect(document.querySelector('[data-team-scope="team"]')).toBeNull()
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull()
    expect(screen.queryByRole("button", { name: /^Inbox/ })).toBeNull()
  })
})
