import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { PiProjectTrustState } from "@/lib/api"
import type { AgentType } from "@/lib/types"

const mockConnection = vi.hoisted(() => ({
  value: {
    status: "connected" as string | null,
    backgroundOutstanding: 0,
    asyncTasks: [] as unknown[],
    remoteControl: null as unknown,
    delegatedChildren: [] as string[],
    goalActive: false,
    isViewer: false,
    isDelegationChild: false,
    reapplyConfig: vi.fn(async () => true),
    connect: vi.fn(async () => undefined),
  },
}))

const api = vi.hoisted(() => ({
  acpPiProjectTrustState: vi.fn(),
  acpPiSetProjectTrust: vi.fn(async () => undefined),
  acpPiAcknowledgeProjectTrust: vi.fn(async () => undefined),
}))

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => mockConnection.value,
}))

vi.mock("@/lib/api", () => ({
  acpPiProjectTrustState: api.acpPiProjectTrustState,
  acpPiSetProjectTrust: api.acpPiSetProjectTrust,
  acpPiAcknowledgeProjectTrust: api.acpPiAcknowledgeProjectTrust,
}))

// #2130 给忙时判断加了「目标在跑」（goalActive）。这里照那条规则补上，测的是
// 横幅把连接上的整份状态交给忙时判断、没有自己挑字段漏掉这一种。
vi.mock("@/lib/connection-teardown", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/connection-teardown")>()
  return {
    ...real,
    isConnectionBusy: (conn: Parameters<typeof real.isConnectionBusy>[0]) =>
      real.isConnectionBusy(conn) ||
      (conn as { goalActive?: boolean }).goalActive === true,
  }
})

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

import { PiProjectTrustBanner } from "./pi-project-trust-banner"

/** A repo shipping `.pi/extensions` with nobody having decided yet. */
function undecidedWithExtension(): PiProjectTrustState {
  return {
    workspace: "/repo",
    resources: [
      {
        path: "/repo/.pi/extensions/marker.js",
        kind: ".pi/extensions",
        executesCode: true,
      },
    ],
    decision: null,
    decidedAt: null,
    trustFile: "/home/u/.pi/agent/trust.json",
    acknowledged: false,
  }
}

/** The upgrade case: a grant already in force that nobody here confirmed. */
function inheritedGrant(): PiProjectTrustState {
  return {
    ...undecidedWithExtension(),
    decision: true,
    decidedAt: "/",
    acknowledged: false,
  }
}

function banner(agentType: AgentType | null = "pi", workingDir = "/repo") {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PiProjectTrustBanner
        contextKey="tab-1"
        agentType={agentType}
        workingDir={workingDir}
      />
    </NextIntlClientProvider>
  )
}

function renderBanner(
  agentType: AgentType | null = "pi",
  workingDir = "/repo"
) {
  return render(banner(agentType, workingDir))
}

const copy = enMessages.Folder.chat.piProjectTrust
const connCopy = enMessages.Folder.statusBar.connection

describe("PiProjectTrustBanner", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConnection.value = {
      status: "connected",
      backgroundOutstanding: 0,
      asyncTasks: [],
      remoteControl: null,
      delegatedChildren: [],
      goalActive: false,
      isViewer: false,
      isDelegationChild: false,
      reapplyConfig: vi.fn(async () => true),
      connect: vi.fn(async () => undefined),
    }
    api.acpPiProjectTrustState.mockResolvedValue(undecidedWithExtension())
  })

  it("prompts when the repo ships trust-gated resources and nobody has decided", async () => {
    renderBanner()

    expect(
      await screen.findByText(copy.descriptionExecutable)
    ).toBeInTheDocument()
  })

  it("stays silent when the repo ships no trust-gated resources", async () => {
    api.acpPiProjectTrustState.mockResolvedValue({
      ...undecidedWithExtension(),
      resources: [],
    })
    renderBanner()

    await waitFor(() => expect(api.acpPiProjectTrustState).toHaveBeenCalled())
    expect(screen.queryByText(copy.title)).not.toBeInTheDocument()
  })

  it("stays silent when the project was declined", async () => {
    api.acpPiProjectTrustState.mockResolvedValue({
      ...undecidedWithExtension(),
      decision: false,
      decidedAt: "/repo",
    })
    renderBanner()

    await waitFor(() => expect(api.acpPiProjectTrustState).toHaveBeenCalled())
    expect(screen.queryByText(copy.title)).not.toBeInTheDocument()
  })

  // Removing the auto-seeding doesn't undo what it already wrote. A grant still
  // in force — especially one inherited from a parent an older build seeded,
  // which covers repos cloned into it afterwards — has to be disclosed, or the
  // upgrade silently leaves the user exposed.
  it("discloses an existing grant the user has not acknowledged", async () => {
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    renderBanner()

    expect(
      await screen.findByText(copy.grantInheritedDescription)
    ).toBeInTheDocument()
  })

  it("stops disclosing a grant once acknowledged", async () => {
    api.acpPiProjectTrustState.mockResolvedValue({
      ...inheritedGrant(),
      acknowledged: true,
    })
    renderBanner()

    await waitFor(() => expect(api.acpPiProjectTrustState).toHaveBeenCalled())
    expect(screen.queryByText(copy.grantTitle)).not.toBeInTheDocument()
  })

  // The launch gate blocks pi while an unacknowledged grant stands, so the
  // notice must be reachable with no connection — that is the whole point.
  it("still surfaces the disclosure while disconnected", async () => {
    mockConnection.value = { ...mockConnection.value, status: "disconnected" }
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    renderBanner()

    expect(
      await screen.findByText(copy.grantInheritedDescription)
    ).toBeInTheDocument()
  })

  // #2101：权限按人不按标签页。刷新后、另一个标签页、手机上接入别的窗口起的
  // 进程的，和起进程的窗口一样能做决定、重启应用。
  it("shows the notice in a window that attached to another window's process", async () => {
    mockConnection.value = { ...mockConnection.value, isViewer: true }
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    renderBanner()

    expect(
      await screen.findByText(copy.grantInheritedDescription)
    ).toBeInTheDocument()
  })

  // Delegation children are the broker's: neither the decision nor the restart
  // that applies it is theirs to make.
  it("stays silent for delegation children", async () => {
    mockConnection.value = { ...mockConnection.value, isDelegationChild: true }
    renderBanner()

    await waitFor(() =>
      expect(api.acpPiProjectTrustState).not.toHaveBeenCalled()
    )
    expect(screen.queryByText(copy.title)).not.toBeInTheDocument()
  })

  it("stays silent for non-pi agents", async () => {
    renderBanner("claude_code")

    await waitFor(() =>
      expect(api.acpPiProjectTrustState).not.toHaveBeenCalled()
    )
    expect(screen.queryByText(copy.title)).not.toBeInTheDocument()
  })

  // A probe issued for workspace A can land after the tab switched to B. Without
  // a generation guard it repopulates state, so the banner would show A's files
  // for B — and answering it would write the decision to A.
  it("ignores a trust-state response that arrives after the workspace changed", async () => {
    let resolveA: (value: PiProjectTrustState) => void = () => {}
    api.acpPiProjectTrustState.mockImplementationOnce(
      () =>
        new Promise<PiProjectTrustState>((resolve) => {
          resolveA = resolve
        })
    )
    const { rerender } = renderBanner()

    api.acpPiProjectTrustState.mockResolvedValue({
      ...undecidedWithExtension(),
      workspace: "/other",
      resources: [],
    })
    rerender(banner("pi", "/other"))
    resolveA(undecidedWithExtension())

    await waitFor(() =>
      expect(api.acpPiProjectTrustState).toHaveBeenCalledWith("/other")
    )
    expect(screen.queryByText(copy.title)).not.toBeInTheDocument()
  })

  it("stops acting on a probe once the tab moves to another workspace", async () => {
    const { rerender } = renderBanner()
    expect(
      await screen.findByText(copy.descriptionExecutable)
    ).toBeInTheDocument()

    api.acpPiProjectTrustState.mockResolvedValue({
      ...undecidedWithExtension(),
      workspace: "/elsewhere",
      resources: [],
    })
    rerender(banner("pi", "/elsewhere"))

    await waitFor(() =>
      expect(
        screen.queryByText(copy.descriptionExecutable)
      ).not.toBeInTheDocument()
    )
    expect(api.acpPiSetProjectTrust).not.toHaveBeenCalled()
  })

  // Trust is resolved once at pi startup, so recording it is only half the job —
  // the running process must restart or it keeps ignoring the resources.
  it("records the decision and restarts pi when the user trusts the project", async () => {
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(await screen.findByRole("button", { name: copy.trust }))

    await waitFor(() =>
      expect(api.acpPiSetProjectTrust).toHaveBeenCalledWith("/repo", true)
    )
    expect(mockConnection.value.reapplyConfig).toHaveBeenCalled()
  })

  // #2101 完成标准 4：信任、撤销、保留授权都要重启 pi。有后台任务、远程控制、
  // 委托在跑时，先问一句，确认了才记下决定并重启。
  it.each([
    ["background work", { backgroundOutstanding: 1 }],
    ["Remote Control", { remoteControl: { url: "rc-link" } }],
    ["a running delegation", { delegatedChildren: ["child-conn"] }],
    ["a running goal", { goalActive: true }],
  ])(
    "asks before restarting pi with %s, and goes ahead once confirmed",
    async (_label, busy) => {
      mockConnection.value = { ...mockConnection.value, ...busy }
      const user = userEvent.setup()
      renderBanner()

      await user.click(await screen.findByRole("button", { name: copy.review }))
      await user.click(await screen.findByRole("button", { name: copy.trust }))

      expect(
        await screen.findByText(connCopy.reconnectInterrupts)
      ).toBeInTheDocument()
      expect(api.acpPiSetProjectTrust).not.toHaveBeenCalled()
      expect(mockConnection.value.reapplyConfig).not.toHaveBeenCalled()

      await user.click(
        screen.getByRole("button", { name: connCopy.reconnectConfirm })
      )
      await waitFor(() =>
        expect(api.acpPiSetProjectTrust).toHaveBeenCalledWith("/repo", true)
      )
      expect(mockConnection.value.reapplyConfig).toHaveBeenCalledTimes(1)
    }
  )

  it("changes nothing when the restart confirmation is cancelled", async () => {
    mockConnection.value = { ...mockConnection.value, backgroundOutstanding: 1 }
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(
      await screen.findByRole("button", { name: copy.keepTrusted })
    )
    await user.click(
      await screen.findByRole("button", { name: connCopy.reconnectCancel })
    )

    expect(api.acpPiAcknowledgeProjectTrust).not.toHaveBeenCalled()
    expect(mockConnection.value.reapplyConfig).not.toHaveBeenCalled()
    expect(
      screen.queryByText(connCopy.reconnectInterrupts)
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: copy.keepTrusted })
    ).toBeInTheDocument()
  })

  // 拒绝不重启 pi，忙也不用问。
  it("declines without asking even while the agent is busy", async () => {
    mockConnection.value = { ...mockConnection.value, backgroundOutstanding: 1 }
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(await screen.findByRole("button", { name: copy.decline }))

    await waitFor(() =>
      expect(api.acpPiSetProjectTrust).toHaveBeenCalledWith("/repo", false)
    )
    expect(
      screen.queryByText(connCopy.reconnectInterrupts)
    ).not.toBeInTheDocument()
  })

  // Declining is a real answer that must be recorded as `false`, not merely a
  // "write nothing" — otherwise the prompt returns on every reconnect.
  it("records a decline without restarting pi", async () => {
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(await screen.findByRole("button", { name: copy.decline }))

    await waitFor(() =>
      expect(api.acpPiSetProjectTrust).toHaveBeenCalledWith("/repo", false)
    )
    expect(mockConnection.value.reapplyConfig).not.toHaveBeenCalled()
  })

  // Revoking has to restart pi too: the running process already loaded the
  // repository's resources, and writing the decision alone would not unload them.
  it("revokes an existing grant and restarts pi", async () => {
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(await screen.findByRole("button", { name: copy.revoke }))

    await waitFor(() =>
      expect(api.acpPiSetProjectTrust).toHaveBeenCalledWith("/repo", null)
    )
    expect(mockConnection.value.reapplyConfig).toHaveBeenCalled()
  })

  it("keeping a grant acknowledges it without touching pi's trust store", async () => {
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(
      await screen.findByRole("button", { name: copy.keepTrusted })
    )

    await waitFor(() =>
      expect(api.acpPiAcknowledgeProjectTrust).toHaveBeenCalledWith("/repo")
    )
    expect(api.acpPiSetProjectTrust).not.toHaveBeenCalled()
  })

  // Acknowledging is what releases the launch gate, so it has to start the pi
  // the gate refused — otherwise the user answers and nothing happens.
  it("starts pi after resolving a gate that blocked the launch", async () => {
    mockConnection.value = { ...mockConnection.value, status: "disconnected" }
    api.acpPiProjectTrustState.mockResolvedValue(inheritedGrant())
    const user = userEvent.setup()
    renderBanner()

    await user.click(await screen.findByRole("button", { name: copy.review }))
    await user.click(
      await screen.findByRole("button", { name: copy.keepTrusted })
    )

    await waitFor(() =>
      expect(mockConnection.value.connect).toHaveBeenCalledWith("pi", "/repo")
    )
    expect(mockConnection.value.reapplyConfig).not.toHaveBeenCalled()
  })
})
