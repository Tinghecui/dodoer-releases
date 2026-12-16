import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { ComponentProps } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

// The shell's own children are not under test: stand each in with a marker.
// 输入框的替身能报「系统拖动正经过这个对话区」，就像 `MessageInput` 那样。
vi.mock("@/components/chat/chat-input", async () => {
  const { useComposerDropZone } =
    await import("@/components/chat/composer/composer-drop-zone")
  return {
    ChatInput: function ChatInput() {
      const zone = useComposerDropZone()
      return (
        <div data-testid="composer" data-has-zone={String(zone !== null)}>
          <button
            onClick={(e) => {
              // 对话区的元素就是包着它的那个对话区根
              e.currentTarget.dataset.zoneIsShell = String(
                zone?.zoneRef.current ===
                  e.currentTarget.closest("[data-conversation-shell]")
              )
              zone?.reportDragOver("composer", true)
            }}
          >
            over
          </button>
          <button onClick={() => zone?.reportDragOver("composer", false)}>
            off
          </button>
        </div>
      )
    },
  }
})
vi.mock("@/components/chat/chat-width-handles", () => ({
  ChatWidthHandles: () => <div data-testid="width-handles" />,
}))
vi.mock("@/components/chat/composer-status-strips", () => ({
  ComposerStatusStrips: () => null,
}))
vi.mock("@/components/chat/remote-control-strip", () => ({
  RemoteControlStrip: (props: {
    remoteControl: { session_url: string | null }
    onTurnOff?: () => void
    canTurnOff: boolean
  }) => (
    <div
      data-testid="remote-control-strip"
      data-url={String(props.remoteControl.session_url)}
      data-can-turn-off={String(props.canTurnOff)}
      data-has-turn-off={String(props.onTurnOff !== undefined)}
    />
  ),
}))
vi.mock("@/components/chat/permission-dialog", async () => {
  const { useTranscriptRoot } =
    await import("@/components/ai-elements/markdown-local-image")
  return {
    PermissionDialog: function PermissionDialog() {
      const root = useTranscriptRoot()
      return <div data-testid="permission" data-root={String(root)} />
    },
  }
})
vi.mock("@/components/chat/question-dialog", () => ({
  QuestionDialog: () => null,
}))
vi.mock("@/components/chat/ask-question-card", () => ({
  AskQuestionCard: () => null,
}))
vi.mock("@/components/chat/plan-approval-card", async () => {
  const { useTranscriptRoot } =
    await import("@/components/ai-elements/markdown-local-image")
  return {
    PlanApprovalCard: function PlanApprovalCard() {
      const root = useTranscriptRoot()
      return <div data-testid="plan-approval" data-root={String(root)} />
    },
  }
})

import { ConversationShell } from "./conversation-shell"

type ShellProps = ComponentProps<typeof ConversationShell>

function renderShell(extra: Partial<ShellProps> = {}) {
  const noop = () => {}
  const props = {
    status: null,
    promptCapabilities: {},
    claudeApiRetry: null,
    pendingPermission: null,
    pendingQuestion: null,
    pendingAskQuestion: null,
    pendingPlanApproval: null,
    onFocus: noop,
    onSend: noop,
    onCancel: noop,
    onRespondPermission: noop,
    onAnswerQuestion: noop,
    onAnswerAskQuestion: noop,
    onAnswerPlanApproval: noop,
    ...extra,
  } as unknown as ShellProps
  return render(
    <ConversationShell {...props}>
      <div data-testid="transcript" />
    </ConversationShell>
  )
}

/** The shell's root: the transcript's host is its child. */
const shellRoot = () =>
  screen.getByTestId("transcript").parentElement!.parentElement!

describe("ConversationShell chat-width handles", () => {
  it("has neither handles nor a gutter by default (canvas cards)", () => {
    renderShell()
    expect(screen.queryByTestId("width-handles")).toBeNull()
    expect(shellRoot().style.getPropertyValue("--chat-gutter")).toBe("")
  })

  it("adds the handles and the window-edge gutter when resizable", () => {
    renderShell({ resizableWidth: true })
    expect(screen.getByTestId("width-handles")).toBeInTheDocument()
    // Mounted beside the transcript, in a positioned host spanning it.
    const host = screen.getByTestId("transcript").parentElement!
    expect(host).toContainElement(screen.getByTestId("width-handles"))
    expect(host).toHaveClass("relative")
    expect(shellRoot().style.getPropertyValue("--chat-gutter")).toBe("12px")
  })
})

describe("who turns the handles on", () => {
  const read = (path: string) =>
    readFileSync(resolve(process.cwd(), path), "utf8")

  it("is the conversation tab, not the zoomable canvas card", () => {
    // Canvas cards render the shell under the board's scale transform, where
    // the handles' pointer maths would be off by the zoom factor.
    // Boolean shorthand only: `resizableWidth={false}` must not pass.
    expect(
      read("src/components/conversations/conversation-detail-panel.tsx")
    ).toMatch(/<ConversationShell\s+resizableWidth\s/)
    expect(
      read("src/components/canvas/canvas-conversation-surface.tsx")
    ).not.toContain("resizableWidth")
  })
})

describe("ConversationShell Remote Control strip", () => {
  it("shows Claude Code's Remote Control while it is on", () => {
    renderShell()
    expect(screen.queryByTestId("remote-control-strip")).toBeNull()

    renderShell({
      status: "connected",
      remoteControl: { session_url: "https://claude.ai/code/session_01" },
      onRemoteControlOff: () => {},
    })
    const strip = screen.getByTestId("remote-control-strip")
    expect(strip).toHaveAttribute(
      "data-url",
      "https://claude.ai/code/session_01"
    )
    expect(strip).toHaveAttribute("data-has-turn-off", "true")
    expect(strip).toHaveAttribute("data-can-turn-off", "true")
  })

  it("lets it be turned off only between turns", () => {
    // The adapter refuses `/remote-control off` while Claude is working.
    renderShell({
      status: "prompting",
      remoteControl: { session_url: null },
      onRemoteControlOff: () => {},
    })
    expect(screen.getByTestId("remote-control-strip")).toHaveAttribute(
      "data-can-turn-off",
      "false"
    )
  })
})

describe("ConversationShell cards below the transcript", () => {
  it("resolve local images against the conversation's folder", () => {
    // Outside the transcript's own image scope, but the same agent wrote
    // them: a plan or a permission request names images as a reply does.
    renderShell({
      defaultPath: "/repo",
      pendingPlanApproval: { approval_id: "a1" } as never,
    })
    expect(screen.getByTestId("permission")).toHaveAttribute(
      "data-root",
      "/repo"
    )
    expect(screen.getByTestId("plan-approval")).toHaveAttribute(
      "data-root",
      "/repo"
    )
  })
})

describe("ConversationShell OS drop zone", () => {
  it("hands its root to the composer as the drop zone", () => {
    renderShell()
    expect(screen.getByTestId("composer").dataset.hasZone).toBe("true")
    fireEvent.click(screen.getByText("over"))
    expect(screen.getByText("over").dataset.zoneIsShell).toBe("true")
  })

  it("highlights the whole area while a drag is over it, and clears after", () => {
    renderShell()
    expect(screen.queryByText("dropFilesToAttach")).toBeNull()
    fireEvent.click(screen.getByText("over"))
    const overlay = screen.getByText("dropFilesToAttach")
    // 画在对话区的根上，盖住 dock，不挡 `elementFromPoint`。
    expect(overlay.parentElement).toBe(shellRoot())
    expect(overlay).toHaveClass("pointer-events-none")
    expect(overlay).toHaveClass("z-30")
    fireEvent.click(screen.getByText("off"))
    expect(screen.queryByText("dropFilesToAttach")).toBeNull()
  })
})

describe("ConversationShell side panel (#1649)", () => {
  it("puts the side panel beside the conversation column, not over it", () => {
    renderShell({ sidePanel: <aside data-testid="side" /> })
    const shell = shellRoot()
    const side = screen.getByTestId("side")
    // 不在对话区里面叠着：和对话区在同一个 flex 行里并排，对话区收窄让位。
    expect(shell).not.toContainElement(side)
    const column = shell.parentElement!
    expect(column).toHaveClass("min-w-0", "flex-1")
    const row = column.parentElement!
    expect(row).toHaveAttribute("data-conversation-row")
    expect(row).toHaveClass("flex")
    expect(row).toContainElement(side)
    expect(side.parentElement).toBe(row)
  })

  it("#3069 isolates the conversation column so its z-20 dock stays under a side-panel overlay", () => {
    renderShell({ sidePanel: <aside data-testid="side" /> })
    const column = shellRoot().parentElement!
    // 对话列自成层叠上下文：里面 z-20 的输入坞、顶栏只在列里比高低，
    // 留言栏变成 z-10 的浮层时盖在整个对话列（含主输入框）上面。
    expect(column).toHaveClass("isolate")
    expect(column.parentElement).toHaveClass("relative")
  })

  it("has no row wrapper without a side panel", () => {
    const { container } = renderShell()
    expect(container.querySelector("[data-conversation-row]")).toBeNull()
  })
})

// #1730：调度员的排队消息和代答记录画在输入框上方。
describe("ConversationShell composer notices", () => {
  it("draws the notices above the composer", () => {
    renderShell({ composerNotices: <div data-testid="dispatch-notices" /> })
    const notices = screen.getByTestId("dispatch-notices")
    const composer = screen.getByTestId("composer")
    expect(
      notices.compareDocumentPosition(composer) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("wraps notices that have nothing to show in a box that collapses", () => {
    function Nothing() {
      return null
    }
    const { container } = renderShell({ composerNotices: <Nothing /> })
    const box = container.querySelector("[data-composer-notices]")
    expect(box).not.toBeNull()
    expect(box).toHaveClass("empty:hidden")
    expect(box).toBeEmptyDOMElement()
  })
})
